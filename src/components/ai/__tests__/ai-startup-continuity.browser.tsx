import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { AiWorkspaceRoot } from '../workspace/ai-workspace-root';
import { AiConversation } from '../workspace/ai-conversation';
import { AiConversationNodeList } from '../workspace/ai-conversation-node-seat';
import { createAiComposerState } from '@/lib/ai/composer-machine';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import { taskTokenBudgetView } from '@/tests/fixtures/task-token-budget';
import { conversationFoldRecording } from '@/tests/fixtures/conversation-fold-runtime';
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
    firstVisibleProcess: events.findIndex((_, index) => projectAgentChatNodes(events.slice(0, index + 1))
      .some(node => node.kind === 'turnProcess' && node.children.some(child => child.kind === 'contextInjection'
        && child.provenance.kind === 'skill-invocation'))),
    completedProcess: events.findIndex(event => event.type === 'turn/end') + 1,
  };
}
