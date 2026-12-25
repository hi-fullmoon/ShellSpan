import { useEffect, useRef, useState } from 'react';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  MessageCircleQuestionIcon,
  PenLineIcon,
  TerminalIcon,
} from 'lucide-react';
import {
  Card,
  CardAction,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
} from '@/components/ui/card';
import {
  Field,
  FieldGroup,
  FieldSet,
  FieldLegend,
  FieldLabel,
  FieldDescription,
  FieldError,
} from '@/components/ui/field';
import { Badge } from '@/components/ui/badge';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Button } from '@/components/ui/button';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
} from '@/components/ui/input-group';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { useI18n } from '@/hooks/useI18n';
import { AiContentTitle } from './ai-content-title';
import { AiControlTooltip } from '../ai-control-tooltip';
import { MarkdownContent } from '../assistant-message-content';
import { AiToolCopyButton } from './ai-tool-presentation';
import { AiSubmissionButtonLabel, submissionFeedbackMs } from './ai-submission-button-label';
import { useAgentQuestionStore } from '@/stores/agentQuestionStore';
import { cn } from '@/lib/utils';
import { formatUserActionInstructions } from '@/lib/ai/user-action-instructions';
import { questionIssue, questionIssueMessageKey, questionSubmissionIssue, type QuestionSubmissionIssue } from '@/lib/ai/question-submission';
import {
  questionKey,
  pendingUserAction,
  type AgentQuestionView,
  type AnswerQuestionInput,
  type QuestionAnswer,
  type UserActionResponse,
} from '@/types/agent-question';
import {
  AI_CONTENT_CODE_CLASS,
  AI_DISCLOSURE_LEADING_CLASS,
  AI_DISCLOSURE_ROW_CLASS,
  AI_DISCLOSURE_SEPARATOR_CLASS,
  AI_DISCLOSURE_SUMMARY_CLASS,
  AI_DISCLOSURE_TITLE_CLASS,
} from './ai-style-classes';

export interface AiQuestionPanelProps {
  readonly question: AgentQuestionView;
  readonly onAnswer?: (input: AnswerQuestionInput) => Promise<void>;
  readonly onRefresh?: (input: AnswerQuestionInput) => Promise<void>;
  readonly onOpenSettings?: () => void;
  readonly onInsertToTerminal?: (code: string) => boolean;
  readonly actionCompleteDisabled?: boolean;
  readonly actionCompleteDisabledReason?: string;
}

const recommendedSuffix = /\s+\(Recommended\)$/i;
type SubmitAction = 'answer' | 'decline' | 'retry' | UserActionResponse;

function isAnswerInvalid(answer: QuestionAnswer): boolean {
  return (!answer.selected.length && !answer.custom?.trim()) ||
    (answer.custom !== undefined && !answer.custom.trim()) ||
    new TextEncoder().encode(answer.custom ?? '').length > 8192;
}

function findNextUnansweredIndex(
  answers: readonly QuestionAnswer[],
  fromIndex: number,
): number {
  for (let i = fromIndex + 1; i < answers.length; i += 1) {
    if (isAnswerInvalid(answers[i])) return i;
  }
  for (let i = 0; i < fromIndex; i += 1) {
    if (isAnswerInvalid(answers[i])) return i;
  }
  return -1;
}

function isDeclinedAnswer(answer: QuestionAnswer, declinedText: string): boolean {
  return answer.selected.length === 0 && answer.custom === declinedText;
}

function isStandaloneUserAction(question: AgentQuestionView): boolean {
  return question.questions.length === 1
    && Boolean(question.questions[0]?.user_action)
    && !question.questions[0]?.options?.length;
}

function actionPanelTitle(question: AgentQuestionView, fallback: string): string {
  if (!isStandaloneUserAction(question)) return fallback;
  const item = question.questions[0];
  const title = item?.question.trim() ?? '';
  const instructions = item?.user_action?.instructions.trimStart() ?? '';
  if (!title || instructions.startsWith(title)) return fallback;
  return title;
}

function RecoveryButtonLabel({ label, busyLabel, busy }: {
  readonly label: string;
  readonly busyLabel: string;
  readonly busy: boolean;
}): React.ReactNode {
  return <span className="grid">
    <span className={cn('col-start-1 row-start-1', busy && 'invisible')} aria-hidden={busy || undefined}>{label}</span>
    <span className={cn('col-start-1 row-start-1', !busy && 'invisible')} aria-hidden={!busy || undefined}>{busyLabel}</span>
  </span>;
}

function SubmitButtonLabel({ label, busy }: { readonly label: string; readonly busy: boolean }): React.ReactNode {
  const { t } = useI18n();
  return <AiSubmissionButtonLabel label={label} busy={busy} busyLabel={t('ai.workspace.question.submitting')} />;
}

export function AiQuestionSeat({ question, onAnswer, ...props }: Omit<AiQuestionPanelProps, 'question'> & {
  readonly question?: AgentQuestionView | null;
}): React.ReactNode {
  const [submittingQuestion, setSubmittingQuestion] = useState<AgentQuestionView | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restoreFocusRafRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    if (restoreFocusRafRef.current !== null) {
      cancelAnimationFrame(restoreFocusRafRef.current);
      restoreFocusRafRef.current = null;
    }
  }, []);

  const displayed = (onAnswer ? submittingQuestion : null) ?? question;
  if (!displayed) return null;

  const panelKey = questionKey(displayed.identity) + (pendingUserAction(displayed) ? ':action' : '');
  return <AiQuestionPanel {...props} key={panelKey} question={displayed}
    onAnswer={onAnswer && (async (input) => {
      setSubmittingQuestion(displayed);
      // Committed events can replace the card before the answer promise settles.
      // Keep the clicked button visible briefly while sending the answer immediately.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const release = () => {
        clearTimeout(timer);
        if (feedbackTimerRef.current === timer) feedbackTimerRef.current = null;
        const active = document.activeElement;
        const shouldRestoreFocus = active instanceof Element
          && Boolean(active.closest('[data-slot="ai-question-panel"]'));
        setSubmittingQuestion((current) => current === displayed ? null : current);
        if (shouldRestoreFocus) {
          if (restoreFocusRafRef.current !== null) cancelAnimationFrame(restoreFocusRafRef.current);
          restoreFocusRafRef.current = requestAnimationFrame(() => {
            restoreFocusRafRef.current = null;
            if (!document.querySelector('[data-slot="ai-question-panel"], [data-slot="ai-approval-panel"]')) {
              document.dispatchEvent(new Event('shellspan:focus-ai-composer'));
            }
          });
        }
      };
      const feedback = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          release();
          resolve();
        }, submissionFeedbackMs);
        feedbackTimerRef.current = timer;
      });
      try {
        await Promise.all([onAnswer(input), feedback]);
      } catch (error) {
        release();
        throw error;
      }
    })}
  />;
}

export function AiQuestionPanel({
  question,
  onAnswer,
  onRefresh,
  onOpenSettings,
  onInsertToTerminal,
  actionCompleteDisabled = false,
  actionCompleteDisabledReason,
}: AiQuestionPanelProps): React.ReactNode {
  const { t } = useI18n();
  const userAction = pendingUserAction(question);
  const copyCommandLabel = t('ai.workspace.tool.copyCommand');
  const key = questionKey(question.identity) + (userAction ? ':action' : '');
  const draft = useAgentQuestionStore((state) => state.drafts[key]);
  const [operation, setOperation] = useState<(
    { readonly kind: 'submit'; readonly action: SubmitAction; readonly answers: readonly QuestionAnswer[] }
    | { readonly kind: 'refresh' }
  ) & { readonly issue: QuestionSubmissionIssue | null } | null>(null);
  const busy = useRef(false);
  const content = useRef<HTMLDivElement>(null);
  const customInputRef = useRef<HTMLTextAreaElement>(null);
  const actionNoteInputRef = useRef<HTMLTextAreaElement>(null);
  const focusNextQuestion = useRef(false);
  const pending = operation !== null;
  const submitting = operation?.kind === 'submit' ? operation.action : null;
  const showRecovery = submitting === 'retry' || (draft?.submission && !submitting);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [transitionDirection, setTransitionDirection] = useState<'forward' | 'backward' | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [changePlanOpen, setChangePlanOpen] = useState(false);
  const [actionNote, setActionNote] = useState('');
  const actionNoteTooLong = new TextEncoder().encode(actionNote).length > 2048;
  useEffect(() => {
    if (content.current) content.current.scrollTop = 0;
    if (!focusNextQuestion.current) return;
    focusNextQuestion.current = false;
    // Base UI registers its replacement items after their first commit.
    const frame = requestAnimationFrame(() => {
      const body = content.current;
      if (!body) return;
      const panel = body.closest('[data-slot="ai-question-panel"]');
      const active = document.activeElement;
      if (active !== document.body && (!panel || !(active instanceof Node) || !panel.contains(active))) return;
      body.scrollTop = 0;
      body.querySelector<HTMLElement>('[data-slot="toggle-group-item"]:not(:disabled), textarea:not(:disabled)')
        ?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [currentIndex]);
  // A rejected acknowledgement does not prove the answer was rejected.
  // Keep the exact operation retryable until committed state removes the form.
  const editingLocked = pending || !!draft?.submission;
  // Retain the displayed issue, including a restored submission's fallback, during recovery.
  const submissionIssue = operation ? operation.issue
    : draft?.submission ? draft.issue ?? questionIssue('unconfirmed') : null;
  useEffect(() => {
    if (submissionIssue && content.current) content.current.scrollTop = content.current.scrollHeight;
  }, [submissionIssue?.reason, submissionIssue?.detail]);
  const answers: readonly QuestionAnswer[] =
    (operation?.kind === 'submit' ? operation.answers : draft?.answers) ??
    question.questions.map((q) => ({ id: q.id, selected: [] }));
  const safeIndex = question.questions.length > 0
    ? Math.min(Math.max(0, currentIndex), question.questions.length - 1)
    : 0;
  const currentQuestion = question.questions[safeIndex];
  if (!currentQuestion) return null;
  const currentAnswer = answers.find((answer) => answer.id === currentQuestion.id) ?? { id: currentQuestion.id, selected: [] };
  const inputId = `${question.identity.questionRequestId}-${safeIndex}`;
  const declinedAnswerText = t('ai.workspace.question.declinedAnswer');
  const tooLong =
    new TextEncoder().encode(currentAnswer.custom ?? '').length > 8192;
  const invalid = answers.some(isAnswerInvalid);
  const currentValid = !isAnswerInvalid(currentAnswer);
  const nextUnanswered = findNextUnansweredIndex(answers, safeIndex);
  const unansweredCount = answers.reduce((count, item) => count + (isAnswerInvalid(item) ? 1 : 0), 0);
  const showContinue = invalid && currentValid && nextUnanswered >= 0;
  const hasCustomAnswer = Boolean(currentAnswer.custom?.trim()) && !tooLong && !isDeclinedAnswer(currentAnswer, declinedAnswerText);
  const goToQuestion = (nextIndex: number, options?: { readonly focusContent?: boolean }): void => {
    const clamped = Math.min(Math.max(0, nextIndex), question.questions.length - 1);
    if (clamped === safeIndex) return;
    setTransitionDirection(clamped > safeIndex ? 'forward' : 'backward');
    if (options?.focusContent) {
      focusNextQuestion.current = true;
    }
    setCurrentIndex(clamped);
  };
  const update = (answer: QuestionAnswer): void => {
    if (pending || useAgentQuestionStore.getState().drafts[key]?.submission) return;
    useAgentQuestionStore
      .getState()
      .setDraft(key, {
        answers: answers.map((a) => (a.id === answer.id ? answer : a)),
      });
  };
  const updateSelection = (selected: string[]): void => {
    if (pending || useAgentQuestionStore.getState().drafts[key]?.submission) return;
    // Treat single-select as radio-like: re-clicking the selected option keeps it chosen
    // and still advances if another question remains unanswered.
    if (!currentQuestion.multi_select && selected.length === 0 && currentAnswer.selected.length > 0) {
      if (nextUnanswered >= 0) {
        goToQuestion(nextUnanswered, { focusContent: true });
      }
      return;
    }
    const nextAnswer: QuestionAnswer = {
      id: currentQuestion.id,
      selected,
      ...(currentQuestion.multi_select && currentAnswer.custom
        ? { custom: currentAnswer.custom }
        : {}),
    };
    const nextAnswers = answers.map((a) => (a.id === nextAnswer.id ? nextAnswer : a));
    update(nextAnswer);
    if (!currentQuestion.multi_select && selected.length > 0) {
      const nextIndex = findNextUnansweredIndex(nextAnswers, safeIndex);
      if (nextIndex >= 0) {
        goToQuestion(nextIndex, { focusContent: true });
      }
    }
  };
  const submit = async (trigger: SubmitAction, nextAnswers = answers, note?: string): Promise<void> => {
    const action = trigger === 'answer' || trigger === 'decline' || trigger === 'retry' ? undefined : trigger;
    const retained = useAgentQuestionStore.getState().drafts[key];
    if (busy.current || (!action && nextAnswers.some(isAnswerInvalid)) || !onAnswer
      || (retained?.issue && !retained.issue.retry)) return;
    const trimmedNote = action === 'change_plan' ? note?.trim() : undefined;
    if (trimmedNote && new TextEncoder().encode(trimmedNote).length > 2048) return;
    const input = retained?.submission ?? {
      identity: question.identity,
      clientOperationId: crypto.randomUUID(),
      answers: nextAnswers,
      ...(action ? { action } : {}),
      ...(trimmedNote ? { actionNote: trimmedNote } : {}),
    };
    useAgentQuestionStore
      .getState()
      .setDraft(key, { answers: input.answers, submission: input, issue: retained?.issue });
    busy.current = true;
    setOperation({ kind: 'submit', action: trigger, answers: input.answers, issue: submissionIssue });
    try {
      await onAnswer(input);
      useAgentQuestionStore.getState().clear(key);
    } catch (error) {
      useAgentQuestionStore.getState().setDraft(key, {
        answers: input.answers, submission: input, issue: questionSubmissionIssue(error),
      });
    } finally {
      busy.current = false;
      setOperation(null);
    }
  };
  const openChangePlanFeedback = (): void => {
    setCollapsed(false);
    setChangePlanOpen(true);
    requestAnimationFrame(() => {
      if (content.current) content.current.scrollTop = content.current.scrollHeight;
      actionNoteInputRef.current?.focus({ preventScroll: true });
    });
  };
  const handoffActionsRef = useRef({
    complete: () => {
      if (actionCompleteDisabled) return;
      void submit('completed', question.answers);
    },
    openFeedback: openChangePlanFeedback,
  });
  handoffActionsRef.current = {
    complete: () => {
      if (actionCompleteDisabled) return;
      void submit('completed', question.answers);
    },
    openFeedback: openChangePlanFeedback,
  };
  useEffect(() => {
    const sessionId = question.identity.sessionId;
    if (!userAction || showRecovery || !onAnswer) {
      useAgentQuestionStore.getState().clearHandoffControl(sessionId, key);
      return;
    }
    useAgentQuestionStore.getState().setHandoffControl(sessionId, {
      questionKey: key,
      pending,
      complete: () => handoffActionsRef.current.complete(),
      openFeedback: () => handoffActionsRef.current.openFeedback(),
    });
    return () => {
      useAgentQuestionStore.getState().clearHandoffControl(sessionId, key);
    };
  }, [key, onAnswer, pending, question.identity.sessionId, showRecovery, userAction]);
  const refresh = async (): Promise<void> => {
    const input = useAgentQuestionStore.getState().drafts[key]?.submission;
    if (busy.current || !input || !onRefresh) return;
    busy.current = true;
    setOperation({ kind: 'refresh', issue: submissionIssue });
    try {
      await onRefresh(input);
      useAgentQuestionStore.getState().clear(key);
    } catch (error) {
      useAgentQuestionStore.getState().setDraft(key, {
        answers: input.answers, submission: input, issue: questionSubmissionIssue(error, 'confirm'),
      });
    } finally {
      busy.current = false;
      setOperation(null);
    }
  };
  const edit = (): void => {
    const retained = useAgentQuestionStore.getState().drafts[key];
    if (busy.current || !retained?.issue?.editable) return;
    useAgentQuestionStore.getState().setDraft(key, { answers: retained.answers });
  };
  const decline = (): void => {
    if (pending || !onAnswer || useAgentQuestionStore.getState().drafts[key]?.submission) return;
    const nextAnswers = answers.map((answer) => answer.id === currentQuestion.id
      ? { id: answer.id, selected: [], custom: declinedAnswerText }
      : answer);
    const nextIndex = findNextUnansweredIndex(nextAnswers, safeIndex);
    if (nextIndex < 0) {
      void submit('decline', nextAnswers);
    } else {
      useAgentQuestionStore.getState().setDraft(key, { answers: nextAnswers });
      goToQuestion(nextIndex, { focusContent: true });
    }
  };
  const handlePanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (collapsed || userAction || editingLocked || showRecovery || event.defaultPrevented || event.nativeEvent.isComposing) {
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      if (!invalid && onAnswer) {
        event.preventDefault();
        void submit('answer');
      } else if (showContinue) {
        event.preventDefault();
        goToQuestion(nextUnanswered, { focusContent: true });
      }
      return;
    }
    if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && question.questions.length > 1) {
      if (event.key === 'ArrowLeft' && safeIndex > 0) {
        event.preventDefault();
        goToQuestion(safeIndex - 1, { focusContent: true });
        return;
      }
      if (event.key === 'ArrowRight' && safeIndex < question.questions.length - 1) {
        event.preventDefault();
        goToQuestion(safeIndex + 1, { focusContent: true });
        return;
      }
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const target = event.target;
    if (
      target instanceof HTMLElement
      && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable)
    ) {
      return;
    }
    if (/^[1-9]$/u.test(event.key) && currentQuestion.options?.length) {
      const optionIndex = Number(event.key) - 1;
      const option = currentQuestion.options[optionIndex];
      if (!option) return;
      event.preventDefault();
      if (currentQuestion.multi_select) {
        const exists = currentAnswer.selected.includes(option.label);
        const nextSelected = exists
          ? currentAnswer.selected.filter((label) => label !== option.label)
          : [...currentAnswer.selected, option.label];
        updateSelection(nextSelected);
      } else {
        updateSelection([option.label]);
      }
    }
  };
  return (
    <Card
      className={cn(
        'ai-question-panel min-h-0 max-h-[min(440px,40dvh)] shrink-0 gap-0 py-0',
        userAction && 'max-h-[min(480px,50dvh)]',
        submissionIssue && 'max-h-[min(520px,55dvh)]',
      )}
      data-slot="ai-question-panel"
      data-question-id={question.identity.questionRequestId}
      data-collapsed={collapsed || undefined}
      onKeyDown={handlePanelKeyDown}
    >
      <CardHeader className="ai-question-panel-header min-h-[70px] shrink-0 gap-[3px] px-[18px] pt-[11px] pb-2 @max-[421px]/ai-workspace:min-h-[66px] @max-[421px]/ai-workspace:px-3 @max-[421px]/ai-workspace:pt-2.5 @max-[421px]/ai-workspace:pb-[7px]">
        <CardDescription className="flex min-w-0 items-center gap-1.5">
          <AiContentTitle>{userAction ? t('ai.workspace.question.actionTitle') : currentQuestion.header ?? t('ai.workspace.question.title')}</AiContentTitle>
          {!userAction && currentQuestion.multi_select && (
            <Badge variant="secondary" size="sm" className="shrink-0">
              {t('ai.workspace.question.multiSelect')}
            </Badge>
          )}
        </CardDescription>
        <CardTitle className="ai-question-panel-title">
          <AiContentTitle key={currentQuestion.id}>
            {userAction ? actionPanelTitle(question, t('ai.workspace.question.actionWaiting')) : currentQuestion.question}
          </AiContentTitle>
        </CardTitle>
        <CardAction className="ai-question-panel-actions flex items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t(
              collapsed
                ? 'ai.workspace.question.expand'
                : 'ai.workspace.question.collapse',
            )}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((value) => !value)}
          >
            <ChevronDownIcon aria-hidden="true" />
          </Button>
        </CardAction>
      </CardHeader>
      {!collapsed && (
        <>
          <CardContent
            ref={content}
            className={cn(
              'ai-question-panel-content min-h-0 overflow-x-hidden overflow-y-auto px-4 pt-1 pb-1.5 @max-[421px]/ai-workspace:px-2.5 @max-[421px]/ai-workspace:pt-1',
              userAction ? 'max-h-none' : 'max-h-65',
            )}
          >
            {userAction ? <FieldGroup className="gap-2" aria-live="polite">
              <MarkdownContent
                copiedLabel={t('common.copied')}
                copyLabel={t('ai.workspace.tool.copyCommand')}
                showCodeBlockActions
                onInsertToTerminal={onInsertToTerminal}
                insertLabel={t('ai.workspace.question.actionInsertCommand')}
                insertedLabel={t('ai.workspace.question.actionInsertedCommand')}
              >
                {formatUserActionInstructions(userAction.instructions)}
              </MarkdownContent>
              <div
                className="ai-question-action-verification flex min-w-0 flex-col gap-2"
                data-slot="ai-question-verification"
              >
                <Field className="gap-1">
                  <FieldDescription>{t('ai.workspace.question.actionVerification')}</FieldDescription>
                  <div className="ai-code-block flex min-w-0 items-baseline" data-ai-copy-region>
                    <pre className={cn(AI_CONTENT_CODE_CLASS, 'flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]')}>
                      <code>{userAction.verification_command}</code>
                    </pre>
                    {/* A zero-size box shares the first text baseline without taking space from the command. */}
                    <span className="relative size-0 shrink-0" data-ai-copy-anchor>
                      <AiToolCopyButton
                        text={userAction.verification_command}
                        label={copyCommandLabel}
                        errorLabel={t('ai.workspace.question.actionCopyFailed')}
                        className="-top-[0.5ex] -translate-y-1/2 [font:var(--ai-font-markdown-code-block)]"
                      />
                    </span>
                  </div>
                </Field>
              </div>
            </FieldGroup> : <FieldGroup className="ai-question-list gap-0">
              <FieldSet
                key={currentQuestion.id}
                className="ai-question-item gap-[5px] p-0"
                data-transition={transitionDirection ?? undefined}
                disabled={editingLocked}
              >
                <FieldLegend className="sr-only">
                  {currentQuestion.header ?? currentQuestion.question}
                </FieldLegend>
                {currentQuestion.options && (
                  <Field>
                    <ToggleGroup
                      className="ai-question-options w-full gap-0.5"
                      aria-label={currentQuestion.question}
                      multiple={currentQuestion.multi_select}
                      value={[...currentAnswer.selected]}
                      onValueChange={updateSelection}
                      orientation="vertical"
                      variant="outline"
                    >
                      {currentQuestion.options.map((option, optionIndex) => (
                        <ToggleGroupItem
                          key={option.label}
                          className="ai-question-option relative h-auto min-h-8 w-full max-w-full shrink items-start justify-start gap-[7px] px-[5px] py-[3px] text-left whitespace-normal"
                          value={option.label}
                          disabled={editingLocked}
                          aria-label={option.label}
                          aria-description={option.description}
                          onKeyDown={(event) => {
                            if (
                              event.key === 'ArrowDown'
                              && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
                              && optionIndex === (currentQuestion.options?.length ?? 0) - 1
                            ) {
                              const input = customInputRef.current;
                              if (input && !input.disabled) {
                                event.preventDefault();
                                input.focus();
                              }
                            }
                          }}
                        >
                          <Badge
                            className="ai-question-option-index size-6 min-w-6 shrink-0 p-0"
                            variant="secondary"
                          >
                            {optionIndex + 1}
                          </Badge>
                          <span className="ai-question-option-copy flex min-w-0 flex-1 flex-col items-start gap-0.5">
                            <span className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5">
                              <span className="ai-question-option-heading">
                                {option.label.replace(recommendedSuffix, '')}
                              </span>
                              {recommendedSuffix.test(option.label) && (
                                <Badge variant="secondary" size="sm">
                                  {t('ai.workspace.question.recommended')}
                                </Badge>
                              )}
                            </span>
                            {option.description && (
                              <span className="ai-question-option-description min-w-0 w-full">
                                {option.description}
                              </span>
                            )}
                          </span>
                          {currentAnswer.selected.includes(option.label) && (
                            <CheckIcon
                              className="ai-question-option-check"
                              aria-hidden="true"
                            />
                          )}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  </Field>
                )}
                <Field
                  className="ai-question-custom-field mt-0 gap-[3px]"
                  data-invalid={tooLong || undefined}
                  data-disabled={editingLocked || undefined}
                >
                  <FieldLabel className="sr-only" htmlFor={inputId}>
                    {t(
                      currentQuestion.options
                        ? 'ai.workspace.question.custom'
                        : 'ai.workspace.question.answer',
                    )}
                  </FieldLabel>
                  <InputGroup
                    className="ai-question-custom-input min-h-8 min-w-[min(240px,100%)]"
                    data-answered={hasCustomAnswer || undefined}
                  >
                    <InputGroupTextarea
                      ref={customInputRef}
                      className="ai-question-textarea mr-0 min-h-8 min-w-0 w-full flex-1 py-1.5 pr-[7px] pl-0 [field-sizing:content]"
                      id={inputId}
                      rows={1}
                      value={currentAnswer.custom ?? ''}
                      disabled={editingLocked}
                      aria-invalid={tooLong || undefined}
                      maxLength={8192}
                      placeholder={t(
                        currentQuestion.options?.length
                          ? currentQuestion.multi_select
                            ? 'ai.workspace.question.customMultiPlaceholder'
                            : 'ai.workspace.question.customPlaceholder'
                          : 'ai.workspace.question.answerPlaceholder',
                      )}
                      onKeyDown={(event) => {
                        if (
                          event.key === 'ArrowUp'
                          && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey
                          && !event.nativeEvent.isComposing
                          && currentQuestion.options?.length
                        ) {
                          const target = event.currentTarget;
                          const atFirstLine = target.selectionStart === target.selectionEnd
                            && !target.value.slice(0, target.selectionStart).includes('\n');
                          if (atFirstLine) {
                            const optionButtons = content.current?.querySelectorAll<HTMLElement>(
                              '[data-slot="toggle-group-item"]:not(:disabled)',
                            );
                            const lastOption = optionButtons?.item(optionButtons.length - 1);
                            if (lastOption) {
                              event.preventDefault();
                              lastOption.focus();
                              return;
                            }
                          }
                        }
                        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        if (editingLocked || tooLong) return;
                        if (!invalid && onAnswer) {
                          void submit('answer');
                          return;
                        }
                        if (currentValid && nextUnanswered >= 0) {
                          goToQuestion(nextUnanswered, { focusContent: true });
                        }
                      }}
                      onChange={(event) =>
                        update({
                          id: currentQuestion.id,
                          selected: currentQuestion.multi_select
                            ? currentAnswer.selected
                            : [],
                          ...(event.target.value
                            ? { custom: event.target.value }
                            : {}),
                        })
                      }
                    />
                    <InputGroupAddon className="mt-1.5 mr-[7px] mb-1.5 ml-[5px] size-6 min-w-5 shrink-0 self-start p-0" align="inline-start">
                      <PenLineIcon aria-hidden="true" />
                    </InputGroupAddon>
                    {hasCustomAnswer && (
                      <InputGroupAddon className="ai-question-custom-check-addon mt-1.5 mr-1.5 mb-1.5 ml-0 size-5 min-w-5 shrink-0 self-start p-0" align="inline-end">
                        <CheckIcon className="ai-question-custom-check size-3.5" aria-hidden="true" />
                      </InputGroupAddon>
                    )}
                  </InputGroup>
                  {tooLong && (
                    <FieldError>
                      {t('ai.workspace.question.tooLong')}
                    </FieldError>
                  )}
                </Field>
              </FieldSet>
            </FieldGroup>}
            {submissionIssue && <FieldError className="mt-2 flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere]" role="alert" data-question-error={submissionIssue.reason}>
              <p className="m-0">{t(questionIssueMessageKey(submissionIssue))}</p>
              {submissionIssue.detail && <pre className={cn(AI_CONTENT_CODE_CLASS, 'ai-code-block max-h-65 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]')} tabIndex={0} aria-label={t('ai.workspace.question.failureReason')}>
                {submissionIssue.detail}
              </pre>}
            </FieldError>}
          </CardContent>
          {userAction && !showRecovery && changePlanOpen ? (
            <CardFooter className="ai-question-panel-footer shrink-0 flex-col items-stretch gap-2 px-4 pt-1 pb-3 @max-[421px]/ai-workspace:px-2.5">
              <Field className="gap-1" data-invalid={actionNoteTooLong || undefined} data-slot="ai-question-action-note">
                <FieldLabel htmlFor={`${question.identity.questionRequestId}-action-note`} className="sr-only">
                  {t('ai.workspace.question.actionNoteLabel')}
                </FieldLabel>
                <InputGroup
                  variant="transparent"
                  className="ai-panel-note-input h-auto min-h-0 items-start"
                  onClick={(event) => {
                    if (event.target === event.currentTarget) {
                      actionNoteInputRef.current?.focus();
                    }
                  }}
                >
                  <InputGroupTextarea
                    ref={actionNoteInputRef}
                    id={`${question.identity.questionRequestId}-action-note`}
                    className="ai-panel-note-textarea min-h-[54px] max-h-28 w-full flex-1 resize-none overflow-y-auto px-3 py-2 [field-sizing:content]"
                    rows={2}
                    disabled={editingLocked}
                    value={actionNote}
                    aria-invalid={actionNoteTooLong || undefined}
                    maxLength={2048}
                    placeholder={t('ai.workspace.question.actionNotePlaceholder')}
                    onChange={(event) => setActionNote(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                      if (event.key === 'Escape' && !pending) {
                        event.preventDefault();
                        event.stopPropagation();
                        setChangePlanOpen(false);
                        return;
                      }
                      if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault();
                        if (!pending && onAnswer && !actionNoteTooLong) {
                          void submit('change_plan', question.answers, actionNote);
                        }
                      }
                    }}
                  />
                </InputGroup>
                {actionNoteTooLong && (
                  <FieldError>
                    {t('ai.workspace.question.actionNoteTooLong')}
                  </FieldError>
                )}
              </Field>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="ai-panel-note-hint @max-[380px]/ai-workspace:hidden">
                  {t('ai.workspace.skillProposal.revisionHint')}
                </span>
                <div className="ai-question-footer-actions ml-auto flex shrink-0 items-center gap-1.5">
                  <Button type="button" variant="outline" size="sm" disabled={pending}
                    onClick={() => setChangePlanOpen(false)}>
                    {t('ai.workspace.question.actionChangePlanBack')}
                  </Button>
                  <Button type="button" size="sm" disabled={pending || !onAnswer || actionNoteTooLong}
                    onClick={() => void submit('change_plan', question.answers, actionNote)}>
                    <SubmitButtonLabel label={t('ai.workspace.question.actionChangePlanSubmit')} busy={submitting === 'change_plan'} />
                  </Button>
                </div>
              </div>
            </CardFooter>
          ) : (
          <CardFooter className="ai-question-panel-footer min-h-12 shrink-0 justify-between gap-2.5 px-3.5 pt-1.5 pb-[7px] @max-[421px]/ai-workspace:flex-wrap @max-[421px]/ai-workspace:px-2.5">
            {!userAction && question.questions.length > 1 && <div className="ai-question-pagination flex shrink-0 items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('ai.workspace.question.previous')}
                disabled={pending || safeIndex === 0}
                onClick={() => goToQuestion(safeIndex - 1)}
              >
                <ChevronLeftIcon aria-hidden="true" />
              </Button>
              <span className="min-w-[38px] text-center" aria-live="polite">
                {safeIndex + 1}/{question.questions.length}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('ai.workspace.question.next')}
                disabled={pending || safeIndex === question.questions.length - 1}
                onClick={() => goToQuestion(safeIndex + 1)}
              >
                <ChevronRightIcon aria-hidden="true" />
              </Button>
            </div>}
            <div className="ai-question-footer-message flex min-w-0 flex-1 items-center">
              {!userAction && !showRecovery && question.questions.length > 1 && unansweredCount > 0 && (
                <span className="truncate text-xs text-muted-foreground @max-[480px]/ai-workspace:hidden">
                  {t('ai.workspace.question.remainingUnanswered', { count: unansweredCount })}
                </span>
              )}
            </div>
            <div className={cn('ai-question-footer-actions flex shrink-0 items-center gap-1.5', userAction && 'min-w-0 max-w-full flex-wrap justify-end')}>
              {showRecovery ? <>
                {onRefresh && <Button type="button" variant={submissionIssue && !submissionIssue.retry && !submissionIssue.editable ? 'default' : 'outline'} size="sm" disabled={pending} onClick={() => void refresh()}>
                  <RecoveryButtonLabel label={t('ai.workspace.question.refresh')} busyLabel={t('ai.workspace.question.refreshing')} busy={operation?.kind === 'refresh'} />
                </Button>}
                {submissionIssue?.reason === 'model' && onOpenSettings && <Button type="button" variant="outline" size="sm" disabled={pending} onClick={onOpenSettings}>
                  {t('ai.workspace.question.openSettings')}
                </Button>}
                {submissionIssue?.editable ? <Button type="button" size="sm" disabled={pending} onClick={edit}>
                  {t('ai.workspace.question.edit')}
                </Button> : (!submissionIssue || submissionIssue.retry) && <Button type="button" size="sm" disabled={pending || !onAnswer} onClick={() => void submit('retry')}>
                  <SubmitButtonLabel label={t('ai.workspace.question.retry')} busy={submitting === 'retry'} />
                </Button>}
              </> : userAction ? <>
                <Button type="button" variant="outline" size="sm" disabled={pending || !onAnswer}
                  onClick={() => void submit('cancelled', question.answers)}>
                  <SubmitButtonLabel label={t('ai.workspace.question.actionCancel')} busy={submitting === 'cancelled'} />
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={pending || !onAnswer}
                  onClick={openChangePlanFeedback}>
                  <SubmitButtonLabel label={t('ai.workspace.question.actionChangePlan')} busy={submitting === 'change_plan'} />
                </Button>
                <AiControlTooltip
                  enabled={Boolean(actionCompleteDisabled && actionCompleteDisabledReason)}
                  controlDisabled={actionCompleteDisabled}
                  label={actionCompleteDisabledReason ?? ''}
                >
                  <Button type="button" size="sm" disabled={pending || !onAnswer || actionCompleteDisabled}
                    onClick={() => void submit('completed', question.answers)}>
                    <SubmitButtonLabel label={t('ai.workspace.question.actionComplete')} busy={submitting === 'completed'} />
                  </Button>
                </AiControlTooltip>
              </> : <>
              <Button
                className="min-w-[68px] @max-[421px]/ai-workspace:min-w-auto"
                type="button"
                variant="outline"
                size="sm"
                disabled={pending || !onAnswer || !!draft?.submission}
                onClick={decline}
              >
                <SubmitButtonLabel label={t('ai.workspace.question.decline')} busy={submitting === 'decline'} />
              </Button>
              {showContinue ? (
                <Button
                  className="min-w-[68px] @max-[421px]/ai-workspace:min-w-auto"
                  type="button"
                  size="sm"
                  disabled={editingLocked}
                  onClick={() => goToQuestion(nextUnanswered, { focusContent: true })}
                >
                  {t('ai.workspace.question.continue')}
                </Button>
              ) : (
                <Button
                  className="min-w-[68px] @max-[421px]/ai-workspace:min-w-auto"
                  type="button"
                  size="sm"
                  disabled={pending || invalid || !onAnswer}
                  onClick={() => void submit('answer')}
                >
                  <SubmitButtonLabel label={t('ai.workspace.question.submit')} busy={submitting === 'answer'} />
                </Button>
              )}
              </>}
            </div>
          </CardFooter>
          )}
        </>
      )}
    </Card>
  );
}

export function AiQuestionHistory({
  question,
}: {
  readonly question: AgentQuestionView;
}): React.ReactNode {
  const { t } = useI18n();
  const key = questionKey(question.identity);
  const [open, setOpen] = useState(false);
  const standaloneAction = isStandaloneUserAction(question);
  const status = standaloneAction
    ? t(
      question.status === 'pending'
        ? 'ai.workspace.question.actionStatus.pending'
        : question.status === 'cancelled' || question.actionResponse === 'cancelled'
          ? 'ai.workspace.question.actionStatus.cancelled'
          : question.actionResponse === 'change_plan'
            ? 'ai.workspace.question.actionStatus.change_plan'
            : 'ai.workspace.question.actionStatus.completed',
    )
    : t(`ai.workspace.question.${question.status}`);
  const historyTitle = t(
    standaloneAction
      ? 'ai.workspace.question.actionHistoryTitle'
      : 'ai.workspace.question.historyTitle',
  );
  const answered = question.questions.filter((item) =>
    (item.user_action && question.actionResponse !== undefined)
    || question.answers.some((answer) => answer.id === item.id),
  ).length;
  const summary = standaloneAction ? status : `${answered}/${question.questions.length} ${status}`;
  useEffect(() => {
    if (question.status !== 'pending') {
      useAgentQuestionStore.getState().clear(key);
      useAgentQuestionStore.getState().clear(`${key}:action`);
    }
  }, [key, question.status]);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div
        className="ai-question-history min-w-0 max-w-full"
        data-expanded={open || undefined}
        data-question-status={question.status}
      >
        <CollapsibleTrigger
          render={(
            <Button
              type="button"
              variant="plain"
              size="sm"
              className={`${AI_DISCLOSURE_ROW_CLASS} ai-question-history-trigger`}
              aria-label={`${historyTitle} ${summary}`}
              aria-expanded={open}
            />
          )}
        >
          <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
            {standaloneAction ? <TerminalIcon /> : <MessageCircleQuestionIcon />}
            <ChevronDownIcon className="ai-disclosure-chevron" />
          </span>
          <span className={AI_DISCLOSURE_TITLE_CLASS}>
            {historyTitle}
          </span>
          <span className={AI_DISCLOSURE_SEPARATOR_CLASS} aria-hidden="true" />
          <span className={AI_DISCLOSURE_SUMMARY_CLASS}>{summary}</span>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <Card
            data-slot="ai-question-history"
            className="ai-question-history-card mt-0.5 ml-1 h-fit max-w-[calc(100%-4px)] shrink-0 gap-0 py-1.5"
            variant="outline"
          >
            <CardHeader className="sr-only">
              <CardTitle>{status}</CardTitle>
            </CardHeader>
            <CardContent className="max-h-65 flex-none overflow-auto px-2.5" tabIndex={0}>
              <FieldGroup className="ai-question-history-list grid auto-rows-max content-start gap-1">
                {question.questions.map((q) => {
                  const answer = question.answers.find((a) => a.id === q.id);
                  return (
                    <FieldSet className="ai-question-history-item flex-none gap-0" key={q.id}>
                      <FieldLegend className="ai-question-history-question mb-0">
                        <AiContentTitle>{q.question}</AiContentTitle>
                      </FieldLegend>
                      {answer && (
                        <FieldDescription className="ai-question-history-answer">
                          {[...answer.selected, answer.custom]
                            .filter(Boolean)
                            .join(' · ')}
                        </FieldDescription>
                      )}
                      {question.actionResponse && <FieldDescription>{t(`ai.workspace.question.actionResult.${question.actionResponse}`)}</FieldDescription>}
                      {question.actionNote && <FieldDescription className="ai-question-history-note">{question.actionNote}</FieldDescription>}
                    </FieldSet>
                  );
                })}
              </FieldGroup>
            </CardContent>
          </Card>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}
