import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import userEvent from '@testing-library/user-event';
import { AiConversation } from '../workspace/ai-conversation';
import { setProcessPanelHeightTiming } from '../workspace/ai-process-disclosure';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import { conversationFoldRecording } from '@/tests/fixtures/conversation-fold-runtime';
import { childFailureEvents } from '@/tests/fixtures/child-recovery-recording';
import { inboxTimelineEvidence } from '@/tests/fixtures/agent-inbox-timeline';
import { taskTokenBudgetEvidence } from '@/tests/fixtures/task-token-budget';
import { sessionEvent } from '@/tests/fixtures/agent-session';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import type { AgentSessionEvent } from '@/types/agent-session';
import '../styles/styles.css';

beforeEach(async () => {
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
});
afterEach(cleanup);

function conversation(events: readonly AgentSessionEvent[], status: 'running' | 'completed' = 'running') {
  // Disclosure choices survive remounts; each test owns an independent view scope.
  const nodes = projectAgentChatNodes(events).map(node => ({
    ...node, sessionId: `${node.sessionId}:${expect.getState().currentTestName}`,
  }));
  return <AiConversation nodes={nodes} status={status} throughSeq={events[events.length - 1]?.seq ?? null} />;
}

function processRows(container: HTMLElement, trigger: HTMLElement): HTMLElement[] {
  const key = trigger.closest<HTMLElement>('[data-ai-node-key]')!.dataset.aiNodeKey;
  return [...container.querySelectorAll<HTMLElement>('[data-ai-process-owner]')]
    .filter(row => row.dataset.aiProcessOwner === key
      && row.querySelector('.ai-transcript-flow-item')?.childElementCount);
}

it('folds recorded process prose in its stable message row without separate copy actions', async () => {
  const { events } = conversationFoldRecording.progress;
  const { container } = render(conversation(events));
  const message = screen.getByText('Two candidate project directories. Let me examine both.');
  expect(message.closest('[data-ai-process-owner]')).toBeInTheDocument();
  expect(within(message.closest('[role="article"]') as HTMLElement).queryByRole('button', { name: 'Copy' })).toBeNull();
  const trigger = container.querySelector<HTMLButtonElement>('.ai-turn-process-trigger')!;
  fireEvent.click(trigger);
  await waitFor(() => expect(message).not.toBeVisible());
  expect(container.querySelectorAll('[data-ai-node-kind="assistantMessage"]')).toHaveLength(2);
  fireEvent.click(trigger);
  expect(await screen.findByText('Two candidate project directories. Let me examine both.')).toBe(message);
  expect(message).toBeVisible();
});

it.each(['en-US', 'zh-CN'] as const)('automatically folds a normally completed recorded turn in %s while keeping its answer visible', async locale => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const { events } = conversationFoldRecording.completed;
  const end = events.findIndex(event => event.type === 'turn/end');
  const { container, rerender } = render(conversation(events.slice(0, end)));
  const trigger = container.querySelector<HTMLButtonElement>('.ai-turn-process-trigger')!;
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  rerender(conversation(events, 'completed'));
  await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'));
  expect(screen.getByText(/COMPACT-CHECK-4719/)).toBeVisible();
  expect(container.querySelector('[data-ai-node-kind="assistantMessage"] .ai-assistant-stopped')).toBeNull();
  expect(container.querySelectorAll('[data-ai-node-kind="turnTail"]')).toHaveLength(1);
});

it('preserves an explicit expansion across completion and remount', async () => {
  const { events } = conversationFoldRecording.completed;
  const end = events.findIndex(event => event.type === 'turn/end');
  const view = render(conversation(events.slice(0, end)));
  const trigger = view.container.querySelector<HTMLButtonElement>('.ai-turn-process-trigger')!;
  fireEvent.click(trigger);
  fireEvent.click(trigger);
  view.rerender(conversation(events, 'completed'));
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  view.unmount();
  const history = render(conversation(events, 'completed'));
  expect(history.container.querySelector('.ai-turn-process-trigger')).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(history.container.querySelector('.ai-turn-process-trigger')!);
});

it('keeps focused process controls mounted when completion arrives', async () => {
  const { events } = conversationFoldRecording.completed;
  const end = events.findIndex(event => event.type === 'turn/end');
  const { container, rerender } = render(conversation(events.slice(0, end)));
  const trigger = container.querySelector<HTMLButtonElement>('.ai-turn-process-trigger')!;
  const control = container.querySelector<HTMLButtonElement>('[data-ai-process-owner] button')!;
  expect(control).toBeInTheDocument();
  control.focus();
  rerender(conversation(events, 'completed'));
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(control).toHaveFocus();
  fireEvent.click(trigger);
});

it('preserves selected process text when completion arrives', () => {
  const { events } = conversationFoldRecording.completed;
  const end = events.findIndex(event => event.type === 'turn/end');
  const { container, rerender } = render(conversation(events.slice(0, end)));
  const body = container.querySelector<HTMLDivElement>('[data-ai-process-child="tool"]')!;
  const range = document.createRange();
  range.selectNodeContents(body);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const text = selection.toString();
  expect(text.trim()).not.toBe('');
  try {
    rerender(conversation(events, 'completed'));
    expect(container.querySelector('.ai-turn-process-trigger')).toHaveAttribute('aria-expanded', 'true');
    expect(selection.toString()).toBe(text);
  } finally {
    selection.removeAllRanges();
  }
});

const inspectableRecordings = [
  ['failed child', childFailureEvents],
  ['incomplete budget', taskTokenBudgetEvidence.events],
  ['interleaved input', inboxTimelineEvidence.events],
] as const;

it('preserves a manual collapse when the recorded request fails and restores its error on expansion', async () => {
  const user = userEvent.setup();
  const failure = childFailureEvents.findIndex(event => event.type === 'request/failure');
  expect(failure).toBeGreaterThan(0);
  const view = render(conversation(childFailureEvents.slice(0, failure)));
  const trigger = view.container.querySelector<HTMLButtonElement>('.ai-turn-process-trigger')!;
  await user.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');

  view.rerender(conversation(childFailureEvents, 'completed'));
  expect(trigger).toHaveAccessibleName('Process failed');
  expect(trigger).toBeEnabled();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await user.click(trigger);
  expect(await screen.findByRole('alert')).toHaveTextContent('Request failed');
});

it.each(inspectableRecordings.flatMap(([name, events]) =>
  (['en-US', 'zh-CN'] as const).map(locale => ({ name, events, locale })),
))('opens $name by default and preserves manual folding in $locale', async ({ events, locale }) => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const user = userEvent.setup();
  const view = render(conversation(events, 'completed'));
  const triggers = view.container.querySelectorAll<HTMLButtonElement>('.ai-turn-process-trigger');
  expect(triggers.length).toBeGreaterThan(0);
  for (const trigger of triggers) {
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toBeEnabled();
    const body = processRows(view.container, trigger)[0];
    expect(body).toBeVisible();
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => expect(body).not.toBeVisible());
  }
  view.rerender(conversation(events, 'completed'));
  for (const trigger of triggers) expect(trigger).toHaveAttribute('aria-expanded', 'false');
  view.unmount();

  const history = render(conversation(events, 'completed'));
  for (const trigger of history.container.querySelectorAll<HTMLButtonElement>('.ai-turn-process-trigger')) {
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(processRows(history.container, trigger)[0]).toBeVisible();
    await user.keyboard(' ');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  }
});

function mountTestPanels(heights: readonly number[]) {
  const container = document.createElement('div');
  const panels = heights.map((height, index) => {
    const panel = document.createElement('div');
    panel.id = `timing-panel-${index}`;
    const body = document.createElement('div');
    body.getBoundingClientRect = () => ({ height } as DOMRect);
    panel.appendChild(body);
    container.appendChild(panel);
    return panel;
  });
  document.body.appendChild(container);
  return {
    panels,
    ids: panels.map(panel => panel.id),
    cleanup: () => container.remove(),
  };
}

it('clears custom height timing for single-panel processes and ignores empty or missing panels', () => {
  const mounted = mountTestPanels([0, 48]);
  try {
    mounted.panels[1].style.setProperty('--ai-process-height-timing', 'linear(0 0%, 1 100%)');
    setProcessPanelHeightTiming(['missing-panel', ...mounted.ids].join(' '), true);
    expect(mounted.panels[0].style.getPropertyValue('--ai-process-height-timing')).toBe('');
    expect(mounted.panels[1].style.getPropertyValue('--ai-process-height-timing')).toBe('');
  } finally {
    mounted.cleanup();
  }
});

it('computes eased single-boundary linear() timings in open and close directions', () => {
  const mounted = mountTestPanels([50, 0, 50]);
  try {
    const ids = [...mounted.ids, 'missing-panel'].join(' ');
    setProcessPanelHeightTiming(ids, true);
    const openFirst = mounted.panels[0].style.getPropertyValue('--ai-process-height-timing');
    const openSecond = mounted.panels[2].style.getPropertyValue('--ai-process-height-timing');
    expect(mounted.panels[1].style.getPropertyValue('--ai-process-height-timing')).toBe('');
    expect(openFirst).toMatch(/^linear\(0 0%, .*, 1 35%, 1 100%\)$/);
    expect(openSecond).toMatch(/^linear\(0 0%, 0 35%, .*, 1 100%\)$/);
    expect(openFirst).not.toContain('NaN');
    expect(openSecond).not.toContain('NaN');

    setProcessPanelHeightTiming(ids, false);
    const closeFirst = mounted.panels[0].style.getPropertyValue('--ai-process-height-timing');
    const closeSecond = mounted.panels[2].style.getPropertyValue('--ai-process-height-timing');
    expect(closeSecond).toMatch(/^linear\(0 0%, .*, 1 35%, 1 100%\)$/);
    expect(closeFirst).toMatch(/^linear\(0 0%, 0 35%, .*, 1 100%\)$/);
  } finally {
    mounted.cleanup();
  }
});

it('folds recovered output-limit partial text inside process and keeps the completed answer clean', async () => {
  const events: AgentSessionEvent[] = [
    sessionEvent(0, { turnId: 'turn-limit', type: 'turn/start' }),
    sessionEvent(1, { turnId: 'turn-limit', stepId: 'step-1', type: 'step/start' }),
    sessionEvent(2, { turnId: 'turn-limit', stepId: 'step-1', type: 'assistant/chunk',
      data: { requestId: 'req-1', textDelta: 'Intermediate draft before limit' } }),
    sessionEvent(3, { turnId: 'turn-limit', stepId: 'step-1', type: 'assistant/message',
      data: { messageId: 'msg-1', content: [{ type: 'text', text: 'Intermediate draft before limit' }],
        usage: {}, stopReason: 'length', interrupted: true } }),
    sessionEvent(4, { turnId: 'turn-limit', stepId: 'step-1', type: 'step/end',
      data: { reason: 'outputLimitContinuation' } }),
    sessionEvent(5, { turnId: 'turn-limit', stepId: 'step-2', type: 'step/start' }),
    sessionEvent(6, { turnId: 'turn-limit', stepId: 'step-2', type: 'assistant/chunk',
      data: { requestId: 'req-2', textDelta: 'Final verified answer' } }),
    sessionEvent(7, { turnId: 'turn-limit', stepId: 'step-2', type: 'assistant/message',
      data: { messageId: 'msg-2', content: [{ type: 'text', text: 'Final verified answer' }],
        usage: {}, stopReason: 'stop', interrupted: false } }),
    sessionEvent(8, { turnId: 'turn-limit', type: 'turn/end', data: { reason: 'completed' } }),
  ];

  const { container } = render(conversation(events, 'completed'));
  const trigger = container.querySelector<HTMLButtonElement>('.ai-turn-process-trigger')!;
  expect(trigger).toHaveAttribute('aria-expanded', 'false');

  const finalAnswer = screen.getByText('Final verified answer');
  expect(finalAnswer).toBeVisible();
  expect(finalAnswer.closest('[data-ai-process-owner]')).toBeNull();
  const topLevelAnswers = [...container.querySelectorAll<HTMLElement>('[data-ai-node-kind="assistantMessage"]')]
    .filter(node => !node.closest('[data-ai-process-owner]'));
  expect(topLevelAnswers).toHaveLength(1);
  expect(topLevelAnswers[0].querySelector('.ai-assistant-stopped')).toBeNull();

  expect(screen.queryByText('Intermediate draft before limit')).toBeNull();

  fireEvent.click(trigger);
  const partial = await screen.findByText('Intermediate draft before limit');
  expect(partial.closest('[data-ai-process-owner]')).toBeInTheDocument();
  await waitFor(() => expect(partial).toBeVisible());
  const rows = processRows(container, trigger);
  const partialRow = partial.closest<HTMLElement>('[data-ai-process-owner]')!;
  const retryRow = screen.getByText('Continuing in smaller steps (1/2)').closest<HTMLElement>('[data-ai-process-owner]')!;
  expect(rows.indexOf(partialRow)).toBeGreaterThanOrEqual(0);
  expect(rows.indexOf(partialRow)).toBeLessThan(rows.indexOf(retryRow));
});

it('defers mounting collapsed process bodies until expanded and unmounts after the collapse settle delay', async () => {
  const { events } = conversationFoldRecording.completed;
  const { container } = render(conversation(events, 'completed'));
  const trigger = container.querySelector<HTMLButtonElement>('.ai-turn-process-trigger')!;
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(container.querySelectorAll('[data-ai-process-owner] .ai-transcript-flow-item')).toHaveLength(0);

  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(container.querySelectorAll('[data-ai-process-owner] .ai-transcript-flow-item').length).toBeGreaterThan(0);

  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  // Remains warm during the transition/reopen window before releasing DOM.
  expect(container.querySelectorAll('[data-ai-process-owner] .ai-transcript-flow-item').length).toBeGreaterThan(0);
  await waitFor(
    () => expect(container.querySelectorAll('[data-ai-process-owner] .ai-transcript-flow-item')).toHaveLength(0),
    { timeout: 2_500 },
  );
});
