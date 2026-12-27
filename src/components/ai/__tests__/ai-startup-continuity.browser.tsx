import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { AiWorkspaceRoot } from '../workspace/ai-workspace-root';
import { AiConversation } from '../workspace/ai-conversation';
import { AiConversationNodeList } from '../workspace/ai-conversation-node-seat';
import { createAiComposerState } from '@/lib/ai/composer-machine';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import { taskTokenBudgetEvidence, taskTokenBudgetView } from '@/tests/fixtures/task-token-budget';
import { conversationFoldRecording } from '@/tests/fixtures/conversation-fold-runtime';
import { withOptimisticConversationNodes } from '@/lib/ai/optimistic-submission';
import type { AgentSessionEvent } from '@/types/agent-session';
import type { Locale } from '@/types';
import capture from '@/tests/fixtures/agent-skills-runtime.json';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import '@/styles/base.css';
import '../styles/styles.css';

export async function mount(host: HTMLElement, locale: Locale = 'zh-CN') {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const root = createRoot(host);
  const context = {};
  const view = taskTokenBudgetView();
  const user = view.nodes.find(node => node.kind === 'userMessage');
  if (!user) throw new Error('Recorded user input is required');
  const events = capture as unknown as AgentSessionEvent[];
  const directEvents = conversationFoldRecording.direct.events;
  const directFirstChunk = directEvents.findIndex(event => event.type === 'assistant/chunk');
  const directUser = {
    ...user,
    key: 'user:direct-continuity',
    sessionId: directEvents[0]?.sessionId ?? user.sessionId,
    turnId: directEvents[0]?.turnId ?? user.turnId,
    messageId: 'direct-continuity',
    clientSubmissionId: undefined,
    content: 'ping',
    delivery: 'committed' as const,
  };
  const followupHistory = taskTokenBudgetEvidence.continuedEvents;
  const followupSessionId = followupHistory[0].sessionId;
  const followupBaseSeq = followupHistory[followupHistory.length - 1].seq + 1;
  const followupUserTemplate = followupHistory.find((event): event is Extract<AgentSessionEvent, { type: 'user/message' }> =>
    event.type === 'user/message' && event.data.message.source.kind === 'user');
  if (!followupUserTemplate) {
    throw new Error('Recorded follow-up user template is required');
  }
  const followupSubId = 'followup-thinking-stability';
  const followupTurnId = 'turn-followup-thinking';
  const followupStepId = 'step-followup-thinking';
  const followupReqId = 'req-followup-thinking';
  let followupSubmitTime = Date.now();
  return {
    delivery(delivery: 'pending' | 'committed' | 'failed') {
      flushSync(() => root.render(<AiConversationNodeList nodes={[{ ...user, delivery }]} />));
    },
    session(stage: 'pending' | 'receipt' | 'committed' | 'navigation') {
      flushSync(() => root.render(<AiWorkspaceRoot scope="workbench"
        submissionContext={stage === 'navigation' ? {} : context}
        view={stage === 'committed' || stage === 'navigation' ? view : null}
        pendingNodes={[user]} composerState={createAiComposerState({
          sessionId: stage === 'pending' ? null : view.summary.id,
          phase: stage === 'pending' || stage === 'receipt' ? 'submitting' : 'idle',
        })} />));
    },
    prefix(length: number, status: 'running' | 'idle' = 'running') {
      flushSync(() => root.render(<AiConversation
        nodes={projectAgentChatNodes(events.slice(0, length)).filter(node => node.kind !== 'systemPrompt')}
        status={status} throughSeq={events[length - 1]?.seq ?? null} />));
    },
    direct(stage: 'submitted' | 'started' | 'streaming' | 'completed') {
      const sliceLength = stage === 'submitted'
        ? 0
        : stage === 'started'
          ? directFirstChunk
          : stage === 'streaming'
            ? directFirstChunk + 1
            : directEvents.length;
      const slice = sliceLength === 0 ? [] : projectAgentChatNodes(directEvents.slice(0, sliceLength));
      flushSync(() => root.render(<AiConversation
        nodes={[directUser, ...slice]}
        status={stage === 'completed' ? 'idle' : 'running'}
        throughSeq={sliceLength === 0 ? null : (directEvents[sliceLength - 1]?.seq ?? null)} />));
    },
    anchoredFollowup(stage: 'history' | 'submitted' | 'started' | 'reasoning' | 'direct') {
      if (stage === 'history') {
        flushSync(() => root.render(<AiConversation
          key="anchored-followup"
          nodes={projectAgentChatNodes(followupHistory)}
          status="idle"
          throughSeq={followupHistory[followupHistory.length - 1]?.seq ?? null} />));
        return;
      }
      if (stage === 'submitted') {
        followupSubmitTime = Date.now();
        const nodes = withOptimisticConversationNodes(projectAgentChatNodes(followupHistory), [{
          clientOperationId: followupSubId,
          sessionId: followupSessionId,
          scopeKey: 'startup-continuity',
          expectedNextSeq: followupBaseSeq,
          delivery: 'pending',
          mode: 'nextTurn',
          startsTurn: true,
          content: 'pong',
          createdAtUnixMs: followupSubmitTime,
        }], 'startup-continuity', followupSessionId);
        flushSync(() => root.render(<AiConversation
          key="anchored-followup"
          nodes={nodes}
          status="running"
          throughSeq={followupHistory[followupHistory.length - 1]?.seq ?? null} />));
        return;
      }
      const turnEvents: AgentSessionEvent[] = [
        ...followupHistory,
        {
          version: 5,
          type: 'user/message',
          sessionId: followupSessionId,
          seq: followupBaseSeq,
          timeUnixMs: followupSubmitTime + 20,
          turnId: followupTurnId,
          data: {
            message: {
              messageId: 'msg-followup-thinking',
              clientSubmissionId: followupSubId,
              source: followupUserTemplate.data.message.source,
              content: 'pong',
            },
          },
        },
        {
          version: 5,
          type: 'turn/start',
          sessionId: followupSessionId,
          seq: followupBaseSeq + 1,
          timeUnixMs: followupSubmitTime + 30,
          turnId: followupTurnId,
        },
        {
          version: 5,
          type: 'step/start',
          sessionId: followupSessionId,
          seq: followupBaseSeq + 2,
          timeUnixMs: followupSubmitTime + 35,
          turnId: followupTurnId,
          stepId: followupStepId,
        },
      ];
      if (stage === 'reasoning') {
        turnEvents.push({
          version: 5,
          type: 'assistant/chunk',
          sessionId: followupSessionId,
          seq: followupBaseSeq + 3,
          timeUnixMs: followupSubmitTime + 1100,
          turnId: followupTurnId,
          stepId: followupStepId,
          data: {
            requestId: followupReqId,
            reasoningDelta: "I'll respond briefly with a friendly ack.",
          },
        });
      } else if (stage === 'direct') {
        turnEvents.push({
          version: 5,
          type: 'assistant/chunk',
          sessionId: followupSessionId,
          seq: followupBaseSeq + 3,
          timeUnixMs: followupSubmitTime + 1100,
          turnId: followupTurnId,
          stepId: followupStepId,
          data: {
            requestId: followupReqId,
            textDelta: 'Pong!',
          },
        });
      }
      flushSync(() => root.render(<AiConversation
        key="anchored-followup"
        nodes={projectAgentChatNodes(turnEvents)}
        status="running"
        throughSeq={turnEvents[turnEvents.length - 1]?.seq ?? null} />));
    },
    firstVisibleProcess: events.findIndex((_, index) => projectAgentChatNodes(events.slice(0, index + 1))
      .some(node => node.kind === 'turnProcess' && node.children.some(child => child.kind === 'contextInjection'
        && child.provenance.kind === 'skill-invocation'))),
    completedProcess: events.findIndex(event => event.type === 'turn/end') + 1,
  };
}
