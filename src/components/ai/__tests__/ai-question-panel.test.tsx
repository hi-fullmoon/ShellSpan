import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AiQuestionPanel,
  AiQuestionHistory,
} from '../workspace/ai-question-panel';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useAgentQuestionStore } from '@/stores/agentQuestionStore';
import type { AgentQuestionView, AnswerQuestionInput } from '@/types/agent-question';
import { questionKey } from '@/types/agent-question';
import { questionSubmissionIssue } from '@/lib/ai/question-submission';
import { createAgentSessionAdapter } from '@/lib/ai/agent-session-adapter';
import '@/components/ai/styles/styles.css';

const question: AgentQuestionView = {
  identity: {
    sessionId: 'session',
    turnId: 'turn',
    stepId: 'step',
    requestId: 'request',
    callId: 'call',
    questionRequestId: 'question',
  },
  questions: [
    {
      id: 'choice',
      question: 'Which approach?',
      multi_select: false,
      options: [
        { label: 'A (Recommended)', description: 'First option' },
        { label: 'B' },
      ],
    },
  ],
  status: 'pending',
  answers: [],
  firstSeq: 1,
  lastSeq: 1,
  timestamp: '2026-09-04T00:00:00Z',
};
beforeEach(async () => {
  useAgentQuestionStore.setState({ drafts: {} });
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
});
afterEach(cleanup);

describe('Question form', () => {
  it.each([
    ['submit', true], ['refresh', true], ['submit', false], ['refresh', false],
  ] as const)('preserves failure content and scroll position during %s recovery (retained issue: %s)', async (operation, withIssue) => {
    const adapter = createAgentSessionAdapter();
    const submission: AnswerQuestionInput = {
      identity: question.identity, clientOperationId: crypto.randomUUID(),
      answers: [{ id: 'choice', selected: ['B'] }],
    };
    try {
      // Use the production adapter's real unavailable-IPC failure, without replacing transport.
      const failure = withIssue ? await adapter.answerQuestion(submission).then(
        () => { throw new Error('Native IPC must be unavailable in this browser test'); },
        error => questionSubmissionIssue(error),
      ) : undefined;
      useAgentQuestionStore.getState().setDraft(questionKey(question.identity), {
        answers: submission.answers, submission, issue: failure,
      });
      const form = render(<AiQuestionPanel question={question} onAnswer={adapter.answerQuestion}
        onRefresh={async input => { await adapter.refresh(input.identity.sessionId); }} />);
      const alert = screen.getByRole('alert');
      const panel = form.container.querySelector('[data-slot="ai-question-panel"]')!;
      const panelClasses = panel.className;
      const content = form.container.querySelector('.ai-question-panel-content')!;
      content.scrollTop = 12;
      fireEvent.click(screen.getByRole('button', {
        name: operation === 'submit' ? 'Retry same answers' : 'Refresh status',
      }));
      expect(screen.getByRole('button', {
        name: operation === 'submit' ? 'Saving answers…' : 'Checking…',
      })).toBeDisabled();
      expect(screen.getByRole('alert')).toBe(alert);
      if (failure) expect(alert.querySelector('pre')?.textContent).toBe(failure.detail);
      else expect(alert).toHaveAttribute('data-question-error', 'unconfirmed');
      expect(panel.className).toBe(panelClasses);
      expect(content.scrollTop).toBe(12);
      expect(screen.getByRole('textbox')).toBeDisabled();
      expect(useAgentQuestionStore.getState().drafts[questionKey(question.identity)].submission).toBe(submission);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh status' })).toBeEnabled());
      expect(screen.getByRole('alert')).toBe(alert);
    } finally { adapter.dispose(); }
  });

  it('does not show an unconfirmed error during the first pending submission', async () => {
    const adapter = createAgentSessionAdapter();
    try {
      const form = render(<AiQuestionPanel question={question} onAnswer={adapter.answerQuestion} />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Continue' } });
      fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
      expect(screen.getByRole('button', { name: 'Saving answers…' })).toBeDisabled();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(form.container.querySelector('[data-slot="ai-question-panel"]')).toHaveClass('max-h-[min(440px,40dvh)]');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Retry same answers' })).toBeEnabled());
      expect(screen.getByRole('alert')).toBeVisible();
    } finally { adapter.dispose(); }
  });

  it.each(['zh-CN', 'en-US'] as const)('retains the actual failure and offers only applicable recovery actions in %s', async locale => {
    await initI18n(locale);
    useAppStore.setState({ locale });
    const user = userEvent.setup();
    const submission: AnswerQuestionInput = {
      identity: question.identity, clientOperationId: crypto.randomUUID(),
      answers: [{ id: 'choice', selected: ['B'] }],
    };
    const refresh = locale === 'zh-CN' ? '刷新状态' : 'Refresh status';
    const retry = locale === 'zh-CN' ? '重试原答案' : 'Retry same answers';
    const edit = locale === 'zh-CN' ? '修改答案' : 'Edit answers';
    const settings = locale === 'zh-CN' ? '模型设置' : 'Model settings';
    const props = {
      question,
      onAnswer: async () => { throw new Error('Unexpected answer submission'); },
      onRefresh: async () => { throw new Error('Unexpected refresh'); },
    };
    for (const diagnostic of [
      'question was cancelled', 'question Session has ended', 'unknown or stale question identity',
      'question cannot bypass required recovery reconciliation', 'question answer conflicts with its committed answer',
    ]) {
      useAgentQuestionStore.getState().setDraft(questionKey(question.identity), {
        answers: submission.answers, submission, issue: questionSubmissionIssue(diagnostic),
      });
      const form = render(<AiQuestionPanel {...props} />);
      expect(screen.getByRole('alert')).toHaveTextContent(diagnostic);
      expect(screen.getByRole('button', { name: refresh })).toBeEnabled();
      expect(screen.queryByRole('button', { name: retry })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: edit })).not.toBeInTheDocument();
      expect(screen.getByRole('textbox')).toBeDisabled();
      form.unmount();
    }
    const issue = questionSubmissionIssue('UNKNOWN_ROUTE: removed-provider');
    useAgentQuestionStore.getState().setDraft(questionKey(question.identity), { answers: submission.answers, submission, issue });
    let opened = 0;
    const first = render(<AiQuestionPanel {...props} onOpenSettings={() => { opened += 1; }} />);
    expect(screen.getByRole('button', { name: retry })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: settings }));
    expect(opened).toBe(1);
    first.unmount();
    const second = render(<AiQuestionPanel {...props} />);
    expect(screen.getByRole('alert')).toHaveTextContent(issue.detail);
    expect(Object.values(useAgentQuestionStore.getState().drafts)[0].submission).toEqual(submission);
    second.unmount();
    useAgentQuestionStore.getState().setDraft(questionKey(question.identity), {
      answers: submission.answers, submission, issue: questionSubmissionIssue('unknown answer id'),
    });
    render(<AiQuestionPanel {...props} />);
    expect(screen.queryByRole('button', { name: retry })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: edit }));
    expect(screen.getByRole('textbox')).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(Object.values(useAgentQuestionStore.getState().drafts)[0]).toEqual({ answers: submission.answers });
  });

  it('keeps question decisions text-only, including disabled submission', () => {
    render(<AiQuestionPanel question={question} onAnswer={async () => {}} />);
    for (const name of ['Skip question', 'Submit']) {
      expect(screen.getByRole('button', { name }).querySelector('svg')).toBeNull();
    }
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();
  });
  it('records a refusal per question and submits when every question is resolved', async () => {
    const submissions: AnswerQuestionInput[] = [];
    const user = userEvent.setup();
    render(<AiQuestionPanel question={{
      ...question,
      questions: [...question.questions, { id: 'second', question: 'Anything else?', multi_select: false }],
    }} onAnswer={async (input) => { submissions.push(input); }} />);
    await user.click(screen.getByRole('button', { name: 'Skip question' }));
    expect(submissions).toHaveLength(0);
    expect(screen.getAllByText('Anything else?')[0]).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Skip question' }));
    await waitFor(() => expect(submissions).toHaveLength(1));
    expect(submissions[0].answers.map((answer) => answer.id)).toEqual(['choice', 'second']);
    for (const answer of submissions[0].answers) {
      expect(answer.selected).toEqual([]);
      expect(answer.custom).toContain('The user declined to answer this question.');
    }
    expect(useAgentQuestionStore.getState().drafts).toEqual({});
  });

  it('preserves answered questions and retries a failed refusal with the same operation', async () => {
    const submissions: AnswerQuestionInput[] = [];
    const user = userEvent.setup();
    const onAnswer = async (input: AnswerQuestionInput): Promise<void> => {
      submissions.push(input);
      if (submissions.length === 1) throw new Error('Submission not confirmed');
    };
    const props = { question: {
      ...question,
      questions: [...question.questions, { id: 'second', question: 'Anything else?', multi_select: false }],
    }, onAnswer };
    const first = render(<AiQuestionPanel {...props} />);
    await user.click(screen.getByRole('button', { name: 'B' }));
    await user.click(screen.getByRole('button', { name: 'Skip question' }));
    await screen.findByRole('alert');
    expect(submissions[0].answers[0]).toEqual({ id: 'choice', selected: ['B'] });
    first.unmount();
    render(<AiQuestionPanel {...props} />);
    await user.click(screen.getByRole('button', { name: 'Retry same answers' }));
    await waitFor(() => expect(submissions).toHaveLength(2));
    expect(submissions[1]).toEqual(submissions[0]);
  });

  it('never auto-selects recommendations; failed IPC retries identical operation and payload after remount', async () => {
    const user = userEvent.setup();
    const onAnswer = vi
      .fn()
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValue(undefined);
    const first = render(
      <AiQuestionPanel question={question} onAnswer={onAnswer} />,
    );
    expect(
      screen.getByRole('button', { name: 'Submit' }),
    ).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'B' }));
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    await screen.findByRole('alert');
    const original = onAnswer.mock.calls[0][0];
    first.unmount();
    render(<AiQuestionPanel question={question} onAnswer={onAnswer} />);
    await user.click(screen.getByRole('button', { name: 'Retry same answers' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
    expect(onAnswer.mock.calls[1][0]).toEqual(original);
    expect(original.answers).toEqual([{ id: 'choice', selected: ['B'] }]);
  });

  it.each(['single', 'multi', 'text'] as const)(
    'locks %s answers after an unconfirmed submission and preserves the retry after remount',
    async (kind) => {
      const multi = kind === 'multi';
      const textOnly = kind === 'text';
      const user = userEvent.setup();
      const submissions: AnswerQuestionInput[] = [];
      const props = {
        question: {
          ...question,
          questions: [{ ...question.questions[0], multi_select: multi,
            options: textOnly ? undefined : question.questions[0].options }],
        },
        onAnswer: async (input: AnswerQuestionInput): Promise<void> => {
          submissions.push(input);
          if (submissions.length === 1) throw new Error('Submission not confirmed');
        },
      };
      const first = render(<AiQuestionPanel {...props} />);
      if (!textOnly) await user.click(screen.getByRole('button', { name: 'B' }));
      if (multi || textOnly) await user.type(screen.getByRole('textbox'), 'Original detail');
      await user.click(screen.getByRole('button', { name: 'Submit' }));
      await screen.findByRole('alert');

      const original = submissions[0];
      const expectLocked = async (): Promise<void> => {
        const text = screen.getByRole('textbox');
        if (!textOnly) {
          const alternative = screen.getByRole('button', { name: 'A (Recommended)' });
          expect(alternative).toBeDisabled();
          expect(screen.getByRole('button', { name: 'B' })).toBeDisabled();
          await user.click(alternative);
          expect(screen.getByRole('button', { name: 'B' })).toHaveAttribute('aria-pressed', 'true');
        }
        expect(text).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'Skip question' })).not.toBeInTheDocument();
        await user.type(text, 'Changed answer');
        // A queued change handler must not discard the saved operation either.
        fireEvent.change(text, { target: { value: 'Changed answer' } });
        expect(text).toHaveValue(multi || textOnly ? 'Original detail' : '');
        expect(Object.values(useAgentQuestionStore.getState().drafts)[0].submission).toEqual(original);
        expect(screen.getByRole('button', { name: 'Retry same answers' })).toBeEnabled();
        expect(screen.getByRole('alert')).toHaveTextContent('same answers');
      };

      await expectLocked();
      first.unmount();
      render(<AiQuestionPanel {...props} />);
      await expectLocked();
      await user.click(screen.getByRole('button', { name: 'Retry same answers' }));
      await waitFor(() => expect(submissions).toHaveLength(2));
      expect(submissions[1]).toEqual(original);
      await waitFor(() => expect(useAgentQuestionStore.getState().drafts).toEqual({}));
    },
  );

  it.each([false, true])(
    'custom input has correct single/multi semantics (%s)',
    async (multi) => {
      const onAnswer = vi.fn().mockResolvedValue(undefined);
      const user = userEvent.setup();
      render(
        <AiQuestionPanel
          question={{
            ...question,
            questions: [{ ...question.questions[0], multi_select: multi }],
          }}
          onAnswer={onAnswer}
        />,
      );
      await user.click(screen.getByRole('button', { name: 'B' }));
      await user.type(screen.getByRole('textbox'), 'Other');
      await user.click(screen.getByRole('button', { name: 'Submit' }));
      expect(onAnswer.mock.calls[0][0].answers).toEqual([
        { id: 'choice', selected: multi ? ['B'] : [], custom: 'Other' },
      ]);
    },
  );

  it('shows one question at a time and preserves answers across pagination', async () => {
    const user = userEvent.setup();
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    render(
      <AiQuestionPanel
        question={{
          ...question,
          questions: [
            { ...question.questions[0], header: 'First decision' },
            {
              id: 'second',
              header: 'Second decision',
              question: 'Which follow-up?',
              multi_select: false,
              options: [{ label: 'C' }, { label: 'D' }],
            },
          ],
        }}
        onAnswer={onAnswer}
      />,
    );
    expect(screen.getAllByText('First decision')[0]).toBeVisible();
    expect(screen.queryByText('Second decision')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'B' }));
    expect(screen.getAllByText('Second decision')[0]).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'D' }));
    expect(screen.getAllByText('Second decision')[0]).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Previous question' }));
    expect(screen.getByRole('button', { name: 'B' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(onAnswer.mock.calls[0][0].answers).toEqual([
      { id: 'choice', selected: ['B'] },
      { id: 'second', selected: ['D'] },
    ]);
  });

  it('keeps multi-select questions on screen until the user moves forward', async () => {
    const user = userEvent.setup();
    render(
      <AiQuestionPanel
        question={{
          ...question,
          questions: [
            {
              ...question.questions[0],
              multi_select: true,
              header: 'Multiple choices',
            },
            {
              id: 'second',
              header: 'Second decision',
              question: 'Which follow-up?',
              multi_select: false,
              options: [{ label: 'C' }],
            },
          ],
        }}
        onAnswer={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'B' }));
    expect(screen.getAllByText('Multiple choices')[0]).toBeVisible();
    expect(screen.queryByText('Second decision')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next question' }));
    expect(screen.getAllByText('Second decision')[0]).toBeVisible();
  });

  it('collapses and restores the active question without losing its draft', async () => {
    const user = userEvent.setup();
    const submissions: AnswerQuestionInput[] = [];
    render(<AiQuestionPanel question={question} onAnswer={async (input) => { submissions.push(input); }} />);
    const headerActions = document.querySelector('.ai-question-panel-actions');
    expect(headerActions?.querySelectorAll('button')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
    await user.type(screen.getByRole('textbox'), 'Keep this');
    const toggle = screen.getByRole('button', { name: 'Collapse question' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand question' })).toHaveAttribute('aria-expanded', 'false');
    expect(headerActions?.querySelectorAll('button')).toHaveLength(1);
    await user.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Collapse question' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('textbox')).toHaveValue('Keep this');
    expect(submissions).toHaveLength(0);
  });

  it('keeps header actions compact while giving pagination arrows a readable size', () => {
    render(
      <AiQuestionPanel
        question={{
          ...question,
          questions: [
            question.questions[0],
            {
              id: 'second',
              question: 'Which follow-up?',
              multi_select: false,
              options: [{ label: 'C' }],
            },
          ],
        }}
        onAnswer={vi.fn()}
      />,
    );

    for (const name of ['Collapse question']) {
      const button = screen.getByRole('button', { name });
      expect(button).toHaveClass('size-8', '[&_svg]:size-3.5');
      expect(button).not.toHaveClass('h-9', 'w-9');
    }

    for (const name of ['Previous question', 'Next question']) {
      const button = screen.getByRole('button', { name });
      expect(button).toHaveClass('size-8', '[&_svg]:size-3.5');
      expect(button).not.toHaveClass('size-6', 'h-9', 'w-9');
    }
  });

  it('keeps drafts separate across sessions, rejects blank/multibyte overflow and has collapsible read-only history', async () => {
    const user = userEvent.setup();
    const first = render(
      <AiQuestionPanel question={question} onAnswer={vi.fn()} />,
    );
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'saved draft' },
    });
    first.unmount();
    const second = render(
      <AiQuestionPanel
        question={{
          ...question,
          identity: { ...question.identity, sessionId: 'other' },
        }}
        onAnswer={vi.fn()}
      />,
    );
    expect(screen.getByRole('textbox')).toHaveValue('');
    second.unmount();
    const restored = render(
      <AiQuestionPanel question={question} onAnswer={vi.fn()} />,
    );
    expect(screen.getByRole('textbox')).toHaveValue('saved draft');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '   ' } });
    expect(
      screen.getByRole('button', { name: 'Submit' }),
    ).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '中'.repeat(2731) },
    });
    expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'true');
    expect(
      screen.getByRole('button', { name: 'Submit' }),
    ).toBeDisabled();
    restored.unmount();
    render(
      <AiQuestionHistory
        question={{
          ...question,
          status: 'answered',
          questions: [
            question.questions[0],
            {
              id: 'path',
              question: 'Where should it be created?',
              multi_select: false,
            },
            {
              id: 'scope',
              question: 'Which features should it include?',
              multi_select: false,
            },
          ],
          answers: [
            { id: 'choice', selected: ['B'] },
            { id: 'path', selected: [], custom: '/root/todo-app' },
            { id: 'scope', selected: ['Minimal CRUD'] },
          ],
        }}
      />,
    );
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    const trigger = screen.getByRole('button', {
      name: 'Question 3/3 Answered',
    });
    expect(trigger).toBeVisible();
    expect(trigger).not.toHaveClass('ai-turn-process-trigger');
    expect(trigger.querySelector('.lucide-message-circle-question-mark')).toBeInTheDocument();
    expect(trigger.querySelector('.ai-disclosure-chevron')).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Which approach?')).not.toBeInTheDocument();
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Which approach?')).toBeVisible();
    expect(
      document.querySelector('[data-slot="ai-question-history"]'),
    ).toHaveAttribute('data-variant', 'outline');
    const historyCard = document.querySelector<HTMLElement>(
      '.ai-question-history-card',
    );
    const historyContent = historyCard?.querySelector<HTMLElement>(
      '[data-slot="card-content"]',
    );
    expect(historyCard).toHaveClass('h-fit', 'ml-1', 'max-w-[calc(100%-4px)]', 'shrink-0', 'py-1.5');
    expect(historyCard).not.toHaveClass('ml-[22px]');
    expect(historyContent).toHaveClass('flex-none', 'px-2.5');
    const historyList = historyCard!.querySelector<HTMLElement>(
      '[data-slot="field-group"]',
    );
    const historyItems = historyCard!.querySelectorAll<HTMLElement>(
      '[data-slot="field-set"]',
    );
    const historyQuestions = historyCard!.querySelectorAll<HTMLElement>(
      '.ai-question-history-question',
    );
    const historyAnswers = historyCard!.querySelectorAll<HTMLElement>(
      '.ai-question-history-answer',
    );
    expect(historyList).toHaveClass(
      'grid',
      'auto-rows-max',
      'content-start',
      'gap-1',
    );
    expect(historyItems).toHaveLength(3);
    historyItems.forEach((item) => {
      expect(item).toHaveClass('flex-none', 'gap-0');
    });
    expect(historyQuestions).toHaveLength(3);
    expect(historyAnswers).toHaveLength(3);
    expect(getComputedStyle(historyQuestions[0]).fontSize).toBe('12px');
    expect(getComputedStyle(historyQuestions[0]).fontWeight).toBe('400');
    expect(getComputedStyle(historyQuestions[0]).color).toBe(
      'var(--ai-text-secondary)',
    );
    expect(getComputedStyle(historyAnswers[0]).fontSize).toBe('14px');
    expect(getComputedStyle(historyAnswers[0]).color).toBe(
      'var(--ai-text)',
    );
    const panel = document.querySelector<HTMLElement>(
      '.ai-question-history > [data-slot="collapsible-content"]',
    );
    expect(getComputedStyle(panel!).height).toBe(
      'var(--collapsible-panel-height)',
    );
    expect(getComputedStyle(panel!).overflow).toBe('hidden');
    expect(getComputedStyle(panel!).transitionProperty).toBe(
      'height, opacity',
    );
  });

  it('supports free-text-only questions and Chinese chrome', async () => {
    await initI18n('zh-CN');
    useAppStore.setState({ locale: 'zh-CN' });
    render(
      <AiQuestionPanel
        question={{
          ...question,
          questions: [
            { id: 'text', question: 'What next?', multi_select: false },
          ],
        }}
        onAnswer={vi.fn()}
      />,
    );
    expect(screen.getByRole('textbox')).toBeVisible();
    expect(screen.getByRole('button', { name: '跳过此题' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '关闭' })).not.toBeInTheDocument();
    expect(screen.queryByText('Submit')).not.toBeInTheDocument();
    expect(screen.getAllByText('What next?')[0]).toBeVisible();
    const footer = document.querySelector('.ai-question-panel-footer');
    expect(footer).toHaveClass('@max-[421px]/ai-workspace:flex-wrap');
    expect(footer).not.toHaveClass('max-[421px]:flex-wrap');
  });

  it('selects options with 1-9 keys and submits custom answers with Enter', async () => {
    const submissions: AnswerQuestionInput[] = [];
    render(
      <AiQuestionPanel
        question={{
          ...question,
          questions: [
            question.questions[0],
            {
              id: 'multi',
              question: 'Pick features',
              multi_select: true,
              options: [
                { label: 'Logs' },
                { label: 'Metrics' },
              ],
            },
          ],
        }}
        onAnswer={async (input) => { submissions.push(input); }}
      />,
    );
    const panel = document.querySelector<HTMLElement>('[data-slot="ai-question-panel"]')!;
    fireEvent.keyDown(panel, { key: '2' });
    expect(screen.getAllByText('Pick features')[0]).toBeVisible();
    fireEvent.keyDown(panel, { key: '1' });
    fireEvent.keyDown(panel, { key: '2' });
    expect(screen.getByRole('button', { name: 'Logs' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Metrics' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(panel, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(submissions).toHaveLength(1));
    expect(submissions[0].answers).toEqual([
      { id: 'choice', selected: ['B'] },
      { id: 'multi', selected: ['Logs', 'Metrics'] },
    ]);
  });

  it('does not intercept 1-9 keys while typing in custom answer and submits on Enter', async () => {
    const submissions: AnswerQuestionInput[] = [];
    render(
      <AiQuestionPanel
        question={question}
        onAnswer={async (input) => { submissions.push(input); }}
      />,
    );
    const textbox = screen.getByRole('textbox');
    fireEvent.keyDown(textbox, { key: '1' });
    expect(screen.getByRole('button', { name: 'A (Recommended)' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.change(textbox, { target: { value: 'Option 1 custom' } });
    fireEvent.keyDown(textbox, { key: 'Enter', shiftKey: true });
    expect(submissions).toHaveLength(0);
    fireEvent.keyDown(textbox, { key: 'Enter' });
    await waitFor(() => expect(submissions).toHaveLength(1));
    expect(submissions[0].answers).toEqual([
      { id: 'choice', selected: [], custom: 'Option 1 custom' },
    ]);
  });

  it('auto-advances to the next unanswered question with wrap-around and keeps single-select choices on re-click', async () => {
    const user = userEvent.setup();
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    render(
      <AiQuestionPanel
        question={{
          ...question,
          questions: [
            { ...question.questions[0], id: 'q1', header: 'Step one', question: 'First?' },
            {
              id: 'q2',
              header: 'Step two',
              question: 'Second?',
              multi_select: false,
              options: [{ label: 'Two-A' }, { label: 'Two-B' }],
            },
            {
              id: 'q3',
              header: 'Step three',
              question: 'Third?',
              multi_select: false,
              options: [{ label: 'Three-A' }, { label: 'Three-B' }],
            },
          ],
        }}
        onAnswer={onAnswer}
      />,
    );

    expect(screen.getByText('3 unanswered')).toBeVisible();

    // Move to Q2 via Next button
    await user.click(screen.getByRole('button', { name: 'Next question' }));
    expect(screen.getAllByText('Second?')[0]).toBeVisible();

    // Selecting Q2 advances forward to Q3
    await user.click(screen.getByRole('button', { name: 'Two-A' }));
    expect(screen.getAllByText('Third?')[0]).toBeVisible();
    expect(screen.getByText('2 unanswered')).toBeVisible();

    // Selecting Q3 wraps around to remaining unanswered Q1
    await user.click(screen.getByRole('button', { name: 'Three-B' }));
    expect(screen.getAllByText('First?')[0]).toBeVisible();

    // Go back to Q2 and re-click the already selected option: keeps selection and jumps to unanswered Q1
    await user.click(screen.getByRole('button', { name: 'Next question' }));
    await user.click(screen.getByRole('button', { name: 'Two-A' }));
    expect(screen.getAllByText('First?')[0]).toBeVisible();

    // Answering final unanswered Q1 stays on Q1 and enables Submit
    await user.click(screen.getByRole('button', { name: 'B' }));
    expect(screen.getAllByText('First?')[0]).toBeVisible();
    expect(screen.getByRole('button', { name: 'B' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();

    // Revising an answered question when all are answered stays in place
    await user.click(screen.getByRole('button', { name: 'A (Recommended)' }));
    expect(screen.getAllByText('First?')[0]).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(onAnswer.mock.calls[0][0].answers).toEqual([
      { id: 'q1', selected: ['A (Recommended)'] },
      { id: 'q2', selected: ['Two-A'] },
      { id: 'q3', selected: ['Three-B'] },
    ]);
  });

  it('shows multi-select badge, Continue CTA, and hides single-question pagination chrome', async () => {
    const user = userEvent.setup();
    const single = render(<AiQuestionPanel question={question} onAnswer={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Previous question' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Next question' })).not.toBeInTheDocument();
    single.unmount();

    const submissions: AnswerQuestionInput[] = [];
    render(
      <AiQuestionPanel
        question={{
          ...question,
          questions: [
            {
              ...question.questions[0],
              id: 'multi',
              multi_select: true,
              question: 'Pick tools',
            },
            {
              id: 'second',
              question: 'Final note?',
              multi_select: false,
            },
          ],
        }}
        onAnswer={async (input) => { submissions.push(input); }}
      />,
    );

    expect(screen.getByText('Multi-select')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Add notes or another answer…');

    // Selecting an option switches primary button to text-only Continue
    await user.click(screen.getByRole('button', { name: 'B' }));
    const continueButton = screen.getByRole('button', { name: 'Continue' });
    expect(continueButton).toBeEnabled();
    expect(continueButton.querySelector('svg')).toBeNull();

    // Cmd/Ctrl+Enter continues when more questions remain
    const panel = document.querySelector<HTMLElement>('[data-slot="ai-question-panel"]')!;
    fireEvent.keyDown(panel, { key: 'Enter', metaKey: true });
    expect(screen.getAllByText('Final note?')[0]).toBeVisible();
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Enter your answer');

    // Typing custom answer highlights input and enables Submit
    await user.type(screen.getByRole('textbox'), 'Ship it');
    expect(document.querySelector('.ai-question-custom-input')).toHaveAttribute('data-answered', 'true');
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(submissions).toHaveLength(1));
    expect(submissions[0].answers).toEqual([
      { id: 'multi', selected: ['B'] },
      { id: 'second', selected: [], custom: 'Ship it' },
    ]);
  });

  it('moves focus seamlessly between last option and custom input with ArrowDown/ArrowUp and Alt+Arrow navigation', async () => {
    render(
      <AiQuestionPanel
        question={{
          ...question,
          questions: [
            question.questions[0],
            {
              id: 'second',
              question: 'Second question?',
              multi_select: false,
              options: [{ label: 'X' }, { label: 'Y' }],
            },
          ],
        }}
        onAnswer={vi.fn()}
      />,
    );

    const lastOption = screen.getByRole('button', { name: 'B' });
    const textbox = screen.getByRole('textbox');
    act(() => {
      lastOption.focus();
    });
    fireEvent.keyDown(lastOption, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(textbox);

    act(() => {
      fireEvent.keyDown(textbox, { key: 'ArrowUp' });
    });
    expect(document.activeElement).toBe(lastOption);

    // Alt+ArrowRight / Alt+ArrowLeft switches questions
    const panel = document.querySelector<HTMLElement>('[data-slot="ai-question-panel"]')!;
    fireEvent.keyDown(panel, { key: 'ArrowRight', altKey: true });
    expect(screen.getAllByText('Second question?')[0]).toBeVisible();
    fireEvent.keyDown(panel, { key: 'ArrowLeft', altKey: true });
    expect(screen.getAllByText('Which approach?')[0]).toBeVisible();
  });

  it('disables Continue verification when actionCompleteDisabled is set while keeping Cancel and Report issue enabled', async () => {
    const user = userEvent.setup();
    const onAnswer = vi.fn(async () => undefined);
    const manualQuestion: AgentQuestionView = {
      ...question,
      questions: [{
        id: 'manual',
        question: 'Complete host check',
        multi_select: false,
        user_action: {
          instructions: 'Verify host fingerprint in terminal.',
          verification_command: 'hostname && id -un',
        },
      }],
      answers: [],
    };

    render(
      <AiQuestionPanel
        question={manualQuestion}
        onAnswer={onAnswer}
        actionCompleteDisabled
        actionCompleteDisabledReason="Terminal is disconnected"
      />,
    );

    const completeButton = screen.getByRole('button', { name: 'Continue verification' });
    expect(completeButton).toBeDisabled();
    await user.click(completeButton);
    expect(onAnswer).not.toHaveBeenCalled();

    act(() => {
      useAgentQuestionStore.getState().handoffControls[manualQuestion.identity.sessionId]?.complete();
    });
    expect(onAnswer).not.toHaveBeenCalled();

    const reportButton = screen.getByRole('button', { name: 'Report issue' });
    const cancelButton = screen.getByRole('button', { name: 'Cancel' });
    expect(reportButton).toBeEnabled();
    expect(cancelButton).toBeEnabled();

    await user.click(cancelButton);
    await waitFor(() => {
      expect(onAnswer).toHaveBeenCalledWith(expect.objectContaining({ action: 'cancelled' }));
    });
  });
});
