import React, { createContext, use, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BrainIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  FileInputIcon,
  FileOutputIcon,
  NotebookTextIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SquareIcon,
  Undo2Icon,
} from 'lucide-react';

import { AssistantMessageContent, StreamingMarkdownContent } from '@/components/ai/assistant-message-content';
import { StreamingText, StreamingTextContext } from '@/components/ai/streaming-text';
import { Bubble, Message, MessageActions } from '@/components/ai/chat-primitives';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Marker as MarkerPrimitive, MarkerContent, MarkerIcon } from '@/components/ui/marker';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import {
  MessageScrollerProvider,
  MessageScroller as ContentScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
} from '@/components/ui/message-scroller';
import { useI18n } from '@/hooks/useI18n';
import type { AiConversationNode, AiConversationNodeOf, AiTurnProcessStatus } from '@/lib/ai/conversation-node';
import type { LocaleKey } from '@/locales';
import { cn } from '@/lib/utils';
import { createStreamingMarkdownSplitter } from '@/lib/streaming-markdown';
import { taskBudgetArtifactTitleKey } from '@/lib/ai/task-token-budget';
import { isRuntimeArtifact } from '@/lib/ai/conversation-artifact';
import { requestErrorMessageKey, requestRetryMessageKey } from '@/lib/ai/request-error';
import { aiErrorMessage } from '@/lib/ai/error-message';
import { AiToolCopyButton, AiToolGroupRow, AiToolRow, AiToolTextSection, toolLiveActionSummary } from './ai-tool-presentation';
import { groupTurnProcessChildren, isHiddenTurnProcessTool } from './ai-conversation-rows';
import { AiTurnFooter } from './ai-turn-footer';
import { AiProcessingStatus } from './ai-processing-status';
import { AiCompactionStatus } from './ai-compaction-status';
import { AiQuestionHistory } from './ai-question-panel';
import { AiFailureRecoveryButtons, AiFailureRecoveryHint } from './ai-failure-recovery';
import { AiNoticeAction } from './ai-notice-action';
import { AiFailedDraftRecovery, AiFailedDraftRecoveryContext, failedDraftForMessage } from './ai-failed-draft-recovery';
import { isReadingProcess, processDisclosureKey, processFoldsOnCompletion, setProcessPanelHeightTiming, storeProcessDisclosure, useProcessDisclosure } from './ai-process-disclosure';
import {
  AI_CONTENT_CODE_CLASS,
  AI_CONTENT_HEADER_CLASS,
  AI_DISCLOSURE_LEADING_CLASS,
  AI_DISCLOSURE_ROW_CLASS,
  AI_DISCLOSURE_SEPARATOR_CLASS,
  AI_DISCLOSURE_SUMMARY_CLASS,
  AI_DISCLOSURE_TITLE_CLASS,
} from './ai-style-classes';

type AiConversationNodeRendererProps<Kind extends AiConversationNode['kind']> = {
  readonly node: AiConversationNodeOf<Kind>;
  readonly inTurnProcess?: boolean;
  readonly turnProcess?: AiConversationNodeOf<'turnProcess'>;
  readonly deferMessageActions?: boolean;
  readonly processControlOnly?: boolean;
  readonly hasResponse?: boolean;
  readonly processPanelIds?: string;
  readonly renderers?: AiConversationNodeRendererMap;
  readonly onOpenStoredOutput?: (node: AiConversationNodeOf<'tool'>, artifactId: string) => void;
  readonly onOpenArtifact?: (node: AiConversationNodeOf<'artifact'>) => void;
};

export type AiConversationNodeRendererMap = {
  readonly [Kind in Exclude<AiConversationNode['kind'], 'runtimeArtifacts'>]: React.ComponentType<AiConversationNodeRendererProps<Kind>>;
};

function assistantText(node: AiConversationNodeOf<'assistantMessage'>): string {
  return node.blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
}

function SemanticNoteDisclosure({
  body,
  bodyClassName,
  icon,
  label,
  summary,
  content,
}: {
  readonly body: string;
  readonly bodyClassName?: string;
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly summary?: string;
  readonly content?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="ai-semantic-note min-w-0 max-w-full" data-expanded={open || undefined}>
        <MarkerPrimitive className="ai-semantic-note-marker min-w-0">
          <CollapsibleTrigger
            render={
              <Button
                type="button"
                variant="plain"
                size="sm"
                className={`${AI_DISCLOSURE_ROW_CLASS} flex-1`}
                aria-label={label}
                aria-expanded={open}
              />
            }
          >
            <MarkerIcon className={AI_DISCLOSURE_LEADING_CLASS}>
              {icon}
              <ChevronDownIcon className="ai-disclosure-chevron" />
            </MarkerIcon>
            <MarkerContent className="ai-semantic-note-heading flex min-w-0 flex-1 items-center">
              <span className={AI_DISCLOSURE_TITLE_CLASS}>{label}</span>
              {summary && (
                <>
                  <span className={AI_DISCLOSURE_SEPARATOR_CLASS} aria-hidden="true" />
                  <span className={AI_DISCLOSURE_SUMMARY_CLASS}>{summary}</span>
                </>
              )}
            </MarkerContent>
          </CollapsibleTrigger>
        </MarkerPrimitive>
        <CollapsibleContent>
          <Separator className="ai-semantic-note-separator" />
          {content ?? (
            <div className={cn(
              'ai-semantic-note-body relative mt-1 ml-1 box-border max-h-65 w-[calc(100%-4px)] overflow-auto px-3 pt-2.5 pb-3 whitespace-pre-wrap [overflow-wrap:anywhere]',
              bodyClassName,
            )}>
              {body}
              <AiToolCopyButton text={body} className="ai-content-copy absolute top-1 right-1" />
            </div>
          )}
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

function SystemPromptRow({ node }: { readonly node: AiConversationNodeOf<'systemPrompt'> }) {
  const { t } = useI18n();
  return <SemanticNoteDisclosure body={node.content} icon={<NotebookTextIcon />} label={t('ai.workspace.systemPrompt')} />;
}

function contextLabelKey(kind: AiConversationNodeOf<'contextInjection'>['provenance']['kind']): LocaleKey {
  switch (kind) {
    case 'runtime':
      return 'ai.workspace.context.runtime';
    case 'plugin':
      return 'ai.workspace.context.plugin';
    case 'skill-catalog':
      return 'ai.workspace.context.skillCatalog';
    case 'agent-instructions':
      return 'ai.workspace.context.agentInstructions';
    case 'skill-invocation':
      return 'ai.workspace.context.skillInvocation';
    case 'session-reference':
      return 'ai.workspace.context.sessionReference';
    case 'form':
      return 'ai.workspace.context.form';
    case 'user':
      return 'ai.workspace.context.user';
  }
}

export function isUserVisibleContextInjection(node: AiConversationNodeOf<'contextInjection'>): boolean {
  return node.provenance.kind !== 'runtime' && node.provenance.kind !== 'agent-instructions' && node.provenance.kind !== 'skill-catalog';
}

function ContextInjectionRow({ node }: { readonly node: AiConversationNodeOf<'contextInjection'> }) {
  const { t } = useI18n();
  if (!isUserVisibleContextInjection(node)) return null;
  const instructions = node.loadedSkill ? node.loadedSkill.instructions.trim() : node.content;
  const sourcePath = node.loadedSkill?.provenance.relativePath?.trim() || null;
  const skillBody = node.loadedSkill && sourcePath
    ? `${instructions}\n\n${t('ai.workspace.skills.source')}: ${sourcePath}`
    : instructions;
  const body = node.loadedSkill ? `${t('ai.workspace.skills.instructions')}\n${skillBody}` : node.content;
  const content = node.provenance.kind === 'skill-invocation' ? (
    <div className="ai-io-card my-1 ml-1 flex min-w-0 max-w-[calc(100%-4px)] flex-col gap-3">
      <AiToolTextSection title={t(node.loadedSkill ? 'ai.workspace.skills.instructions' : 'ai.workspace.skills.loadFailed')} text={skillBody} copyText={body} />
    </div>
  ) : node.provenance.kind === 'session-reference' ? (
    <div className="ai-io-card my-1 ml-1 flex min-w-0 max-w-[calc(100%-4px)] flex-col gap-3">
      <AiToolTextSection title={t('ai.workspace.context.sessionReference')} text={node.content} copyText={node.content} showHeader={false} />
    </div>
  ) : undefined;
  return (
    <SemanticNoteDisclosure
      body={body}
      content={content}
      icon={<FileInputIcon />}
      label={t(contextLabelKey(node.provenance.kind))}
      summary={node.provenance.label}
    />
  );
}

import { AiCommittedImages } from './ai-image-attachments';
import { AiDocumentAttachments } from './ai-document-attachments';
import { AiDraftAttachmentRail, UnifiedAttachmentContext } from './ai-image-draft-rail';
import { AiControlTooltip } from '../ai-control-tooltip';
import { decodeDocumentMessage } from '@/lib/ai/document-message';
import { AiUserMessageText } from './ai-user-message-text';

export interface AiMessageRewindContextValue {
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly onRequestRewind: (node: AiConversationNodeOf<'userMessage'>) => void;
}

export const AiMessageRewindContext = createContext<AiMessageRewindContextValue | undefined>(undefined);

function UserMessageNodeView({ node }: { readonly node: AiConversationNodeOf<'userMessage'> }) {
  const { t } = useI18n();
  const rewind = use(AiMessageRewindContext);
  // Only failed sends subscribe to recovery; typing must not rerender committed history.
  const recovery = node.delivery === 'failed' || node.delivery === 'unconfirmed'
    ? use(AiFailedDraftRecoveryContext) : undefined;
  const failed = failedDraftForMessage(node, recovery?.composerState?.failedDrafts ?? []);
  // Keep the same animation across receipt updates; committed history never
  // starts a send animation when it is mounted or reopened.
  const reveal = useRef(node.delivery === 'pending');
  const message = decodeDocumentMessage(node.content);
  const files = message.documents.filter(document => document.chatTitle === undefined);
  const references = message.documents.filter(document => document.chatTitle !== undefined);
  const showRewindAction = Boolean(rewind && node.delivery === 'committed' && node.inputKind !== 'steer');
  const rewindDisabled = Boolean(rewind && !rewind.enabled);
  const rewindLabel = rewindDisabled && rewind?.disabledReason
    ? rewind.disabledReason
    : t('ai.workspace.rewind.action');
  const pendingIndicator = failed ? null : node.delivery === 'confirming' || node.delivery === 'unconfirmed' ? (
    <Badge variant="secondary">{t(node.delivery === 'unconfirmed' ? 'ai.workspace.messageUnconfirmed' : 'ai.workspace.messageConfirming')}</Badge>
  ) : node.delivery === 'pending' ? (
    <Spinner className="ai-user-sending" aria-label={t('ai.workspace.messagePending')} />
  ) : null;
  return (
    <Message role="user">
      {node.inputKind === 'steer' && (
        <Badge variant="secondary" className="self-end">
          {t('ai.workspace.messageSteering')}
        </Badge>
      )}
      {Boolean(node.images?.length || message.documents.length) && (
        <div className="ai-user-attachments relative flex w-max min-w-0 max-w-full flex-col items-end gap-1.5">
          {!message.text && pendingIndicator}
          <UnifiedAttachmentContext value={true}>
            {Boolean(node.images?.length || files.length) && <AiDraftAttachmentRail unified count={(node.images?.length ?? 0) + files.length}>
              <AiCommittedImages sessionId={node.sessionId} images={node.images} />
              <AiDocumentAttachments composer documents={files} />
            </AiDraftAttachmentRail>}
            <AiDocumentAttachments composer documents={references} />
          </UnifiedAttachmentContext>
        </div>
      )}
      {(message.text || node.delivery === 'failed' || failed?.hasImages) && (
        <Bubble role="user" className={reveal.current ? 'ai-user-bubble-enter' : undefined}>
          {pendingIndicator}
          <AiUserMessageText key={message.text} text={message.text || (failed?.hasImages ? t('ai.workspace.images.attachments') : '')} />
          {node.delivery === 'failed' && !failed && (
            <span className="ai-user-delivery mt-0.5 block" data-state={node.delivery}>
              {t('ai.workspace.messageNotSent')}
            </span>
          )}
        </Bubble>
      )}
      {failed && <AiFailedDraftRecovery {...recovery} failed={failed} />}
      <MessageActions text={message.text} timestamp={node.timestamp || undefined} align="end">
        {showRewindAction && rewind && (
          <AiControlTooltip label={rewindLabel} controlDisabled={rewindDisabled}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="ai-message-action grid size-6 place-items-center p-0"
              aria-label={rewindLabel}
              disabled={rewindDisabled}
              data-ai-message-rewind=""
              onClick={() => rewind.onRequestRewind(node)}
            >
              <Undo2Icon data-icon="inline-start" />
            </Button>
          </AiControlTooltip>
        )}
      </MessageActions>
    </Message>
  );
}

export interface AiContinueGenerationContextValue {
  readonly latestAssistantKey: string | null;
  readonly busy: boolean;
  readonly onContinue: () => void;
}

export const AiContinueGenerationContext = createContext<AiContinueGenerationContextValue | undefined>(undefined);

function AssistantMessageNodeView({ node, inTurnProcess = false, deferMessageActions = false }: AiConversationNodeRendererProps<'assistantMessage'>) {
  const { t } = useI18n();
  const text = assistantText(node);
  const canResumeState = node.state === 'interrupted' || node.state === 'cancelled' || node.partialReason === 'outputLimit';
  const continueContext = canResumeState ? use(AiContinueGenerationContext) : undefined;
  const showContinue = Boolean(canResumeState && continueContext && continueContext.latestAssistantKey === node.key);
  if (!text) return null;
  return (
    <Message role="assistant">
      <Bubble role="assistant">
        <AssistantMessageContent blocks={node.blocks} streaming={node.state === 'streaming'} />
        {(node.state === 'interrupted' || node.state === 'failed' || node.state === 'cancelled') && (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <span className="ai-assistant-stopped inline-flex items-center px-1.5" data-state={node.state}>
              {node.partialReason === 'outputLimit'
                ? t('ai.workspace.messageOutputLimit')
                : node.state === 'failed'
                  ? t('ai.message.failed')
                  : node.state === 'cancelled'
                    ? t('ai.message.cancelled')
                    : t('ai.workspace.messageInterrupted')}
            </span>
            {showContinue && continueContext && (
              <AiNoticeAction
                className="ai-continue-generation h-[18px] font-normal leading-[18px] text-muted-foreground hover:text-foreground"
                disabled={continueContext.busy}
                onClick={continueContext.onContinue}
              >
                {t('ai.workspace.continueGeneration')}
              </AiNoticeAction>
            )}
          </div>
        )}
      </Bubble>
      {!inTurnProcess && !deferMessageActions && !node.hasTurnTail && node.state === 'completed' && (
        <MessageActions text={text} timestamp={node.timestamp} align="start" className="ai-assistant-actions -ml-1 mt-2.5" />
      )}
    </Message>
  );
}

function ReasoningContent({ children, streaming }: { readonly children: string; readonly streaming: boolean }) {
  const { t } = useI18n();
  const [defaultScrollPosition] = useState<'start' | 'end'>(streaming ? 'end' : 'start');
  const splitMarkdown = useMemo(() => createStreamingMarkdownSplitter(), []);
  const chunks = useMemo(() => splitMarkdown(children), [children, splitMarkdown]);
  const previousSource = useRef('');
  const previous = children.startsWith(previousSource.current) ? previousSource.current : '';
  useLayoutEffect(() => {
    previousSource.current = children;
  }, [children]);
  let offset = 0;
  return (
    <MessageScrollerProvider autoScroll={streaming} defaultScrollPosition={defaultScrollPosition}>
      <ContentScroller className="ai-reasoning-scroll h-auto max-h-65 w-full">
        <MessageScrollerViewport className="ai-reasoning-viewport h-auto" aria-label={t('ai.workspace.reasoning')}>
          <MessageScrollerContent className="ai-reasoning-body min-h-0 min-w-0 gap-0 py-1 pl-1 whitespace-normal [overflow-wrap:anywhere]">
            {chunks.map((chunk, index) => {
              // A completed look-ahead line can move already visible text into a new
              // chunk. Seed its reveal baseline instead of replaying its entrance.
              const initialSource = previous.slice(offset, offset + chunk.length);
              offset += chunk.length;
              return (
                <StreamingMarkdownContent
                  key={index}
                  initialSource={initialSource}
                  copiedLabel={t('common.copied')}
                  copyLabel={t('common.copy')}
                  showCodeBlockActions={false}
                  streaming={streaming && index === chunks.length - 1}
                >
                  {chunk}
                </StreamingMarkdownContent>
              );
            })}
          </MessageScrollerContent>
        </MessageScrollerViewport>
      </ContentScroller>
    </MessageScrollerProvider>
  );
}

const MAX_LIVE_ELAPSED_MS = 24 * 60 * 60 * 1_000;

function parseStartedAtUnixMs(startedAtUnixMs?: number, timestamp?: string): number | null {
  if (typeof startedAtUnixMs === 'number' && Number.isFinite(startedAtUnixMs)) return startedAtUnixMs;
  if (!timestamp) return null;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatElapsedDuration(
  milliseconds: number,
  t: ReturnType<typeof useI18n>['t'],
  fractional: boolean,
): string {
  const safeMs = Math.max(0, milliseconds);
  const seconds = fractional && safeMs < 10_000
    ? Math.max(0.1, Math.round(safeMs / 100) / 10)
    : fractional
      ? Math.round(safeMs / 1_000)
      : Math.floor(safeMs / 1_000);
  if (seconds < 60) {
    return t('ai.workspace.duration.seconds', { seconds });
  }
  const wholeSeconds = Math.floor(seconds);
  return t('ai.workspace.duration.minutes', {
    minutes: Math.floor(wholeSeconds / 60),
    seconds: wholeSeconds % 60,
  });
}

const ElapsedTimer = React.memo(function ElapsedTimer({
  startedAtUnixMs,
  active,
  withSeparator = false,
  className,
}: {
  readonly startedAtUnixMs: number | null;
  readonly active: boolean;
  readonly withSeparator?: boolean;
  readonly className?: string;
}) {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || startedAtUnixMs === null) return;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    const start = (): void => {
      if (intervalId !== null) return;
      setNow(Date.now());
      intervalId = setInterval(() => setNow(Date.now()), 1_000);
    };
    const stop = (): void => {
      if (intervalId === null) return;
      clearInterval(intervalId);
      intervalId = null;
    };
    const syncVisibility = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') stop();
      else start();
    };
    syncVisibility();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', syncVisibility);
    }
    return () => {
      stop();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', syncVisibility);
      }
    };
  }, [active, startedAtUnixMs]);
  if (!active || startedAtUnixMs === null) return null;
  const elapsedMs = now - startedAtUnixMs;
  if (elapsedMs < 1_000 || elapsedMs > MAX_LIVE_ELAPSED_MS) return null;
  return (
    <>
      {withSeparator && <span className={AI_DISCLOSURE_SEPARATOR_CLASS} aria-hidden="true" />}
      <span
        className={cn('ai-elapsed-timer shrink-0 tabular-nums whitespace-nowrap', className)}
        data-ai-elapsed-timer=""
        aria-hidden="true"
      >
        {formatElapsedDuration(elapsedMs, t, false)}
      </span>
    </>
  );
});

function ReasoningNodeView({ node }: { readonly node: AiConversationNodeOf<'reasoning'> }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const isStreaming = node.state === 'streaming';
  const wasStreamingRef = useRef(isStreaming);
  const [announcement, setAnnouncement] = useState('');
  const lines = node.content.trim().split('\n');
  const summary = (isStreaming ? lines[lines.length - 1] : lines[0]) || node.summary.trim();
  const title = isStreaming ? t('ai.thinking.inProgress') : node.state === 'interrupted' ? t('ai.thinking.interrupted') : t('ai.workspace.reasoning');
  const startedAtUnixMs = parseStartedAtUnixMs(node.startedAtUnixMs, node.timestamp);
  const completedDuration = !isStreaming && typeof node.durationMs === 'number' && node.durationMs >= 100
    ? formatElapsedDuration(node.durationMs, t, true)
    : null;

  useEffect(() => {
    if (wasStreamingRef.current && !isStreaming && completedDuration) {
      setAnnouncement(t('ai.thinking.completedDuration', { duration: completedDuration }));
    }
    wasStreamingRef.current = isStreaming;
  }, [completedDuration, isStreaming, t]);

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div
        className="ai-reasoning-row flex min-w-0 flex-col"
        data-state={isStreaming ? 'running' : node.state === 'interrupted' ? 'interrupted' : 'ok'}
        data-expanded={open || undefined}
        role={isStreaming ? 'status' : undefined}
      >
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="plain"
              size="sm"
              className={AI_DISCLOSURE_ROW_CLASS}
              aria-label={summary ? `${title} ${summary}` : title}
              aria-expanded={open}
            />
          }
        >
          <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
            <BrainIcon />
            <ChevronDownIcon className="ai-disclosure-chevron" />
          </span>
          <span className={cn(AI_DISCLOSURE_TITLE_CLASS, isStreaming && 'shimmer')}>{title}</span>
          {summary && (
            <>
              <span className={AI_DISCLOSURE_SEPARATOR_CLASS} aria-hidden="true" />
              <span className={AI_DISCLOSURE_SUMMARY_CLASS}>
                <StreamingTextContext.Provider value={isStreaming}>
                  <StreamingText key={isStreaming ? lines.length - 1 : 0}>{summary}</StreamingText>
                </StreamingTextContext.Provider>
              </span>
            </>
          )}
          {isStreaming ? (
            <ElapsedTimer
              startedAtUnixMs={startedAtUnixMs}
              active
              className={cn('ai-tool-duration', summary ? 'ml-2' : 'ml-auto pl-2')}
            />
          ) : completedDuration ? (
            <span
              className={cn(
                'ai-tool-meta inline-flex shrink-0 items-baseline whitespace-nowrap',
                summary ? 'ml-2' : 'ml-auto pl-2',
              )}
            >
              <span
                className="ai-tool-duration tabular-nums"
                data-ai-reasoning-duration=""
              >
                {completedDuration}
              </span>
            </span>
          ) : null}
        </CollapsibleTrigger>
        {announcement && <span className="sr-only" aria-live="polite">{announcement}</span>}
        <CollapsibleContent>
          <ReasoningContent streaming={isStreaming}>{node.content || node.summary}</ReasoningContent>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

function AskReasoningNodeView({ node }: { readonly node: AiConversationNodeOf<'reasoning'> }) {
  const { t } = useI18n();
  const [manualOpen, setManualOpen] = useState<boolean>();
  const isStreaming = node.state === 'streaming';
  const wasStreamingRef = useRef(isStreaming);
  const [announcement, setAnnouncement] = useState('');
  const open = manualOpen ?? isStreaming;
  const title = isStreaming ? t('ai.thinking.inProgress') : node.state === 'interrupted' ? t('ai.thinking.interrupted') : t('ai.thinking');
  const startedAtUnixMs = parseStartedAtUnixMs(node.startedAtUnixMs, node.timestamp);
  const completedDuration = !isStreaming && typeof node.durationMs === 'number' && node.durationMs >= 100
    ? formatElapsedDuration(node.durationMs, t, true)
    : null;

  useEffect(() => {
    if (wasStreamingRef.current && !isStreaming && completedDuration) {
      setAnnouncement(t('ai.thinking.completedDuration', { duration: completedDuration }));
    }
    wasStreamingRef.current = isStreaming;
  }, [completedDuration, isStreaming, t]);

  return (
    <Collapsible open={open} onOpenChange={setManualOpen}>
      <div
        className="ai-reasoning-row ai-ask-reasoning-row flex min-w-0 flex-col"
        data-state={isStreaming ? 'running' : node.state === 'interrupted' ? 'interrupted' : 'ok'}
        data-expanded={open || undefined}
        role={isStreaming ? 'status' : undefined}
      >
        <CollapsibleTrigger
          render={<Button type="button" variant="plain" size="sm" className={AI_DISCLOSURE_ROW_CLASS} aria-label={title} aria-expanded={open} />}
        >
          <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
            <BrainIcon />
            <ChevronDownIcon className="ai-disclosure-chevron" />
          </span>
          <span className={cn(AI_DISCLOSURE_TITLE_CLASS, isStreaming && 'shimmer')}>{title}</span>
          {isStreaming ? (
            <ElapsedTimer startedAtUnixMs={startedAtUnixMs} active className="ml-1.5" />
          ) : completedDuration ? (
            <span
              className="ai-elapsed-duration ml-1.5 shrink-0 tabular-nums whitespace-nowrap"
              data-ai-reasoning-duration=""
            >
              {completedDuration}
            </span>
          ) : null}
        </CollapsibleTrigger>
        {announcement && <span className="sr-only" aria-live="polite">{announcement}</span>}
        <CollapsibleContent>
          <ReasoningContent streaming={isStreaming}>{node.content || node.summary}</ReasoningContent>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

function ToolNodeView({
  node,
  onOpenStoredOutput,
}: {
  readonly node: AiConversationNodeOf<'tool'>;
  readonly onOpenStoredOutput?: (node: AiConversationNodeOf<'tool'>, artifactId: string) => void;
}) {
  return <AiToolRow node={node} onOpenStoredOutput={onOpenStoredOutput} />;
}

function ArtifactNodeView({
  node,
  onOpenArtifact,
}: {
  readonly node: AiConversationNodeOf<'artifact'>;
  readonly onOpenArtifact?: (node: AiConversationNodeOf<'artifact'>) => void;
}) {
  const { t } = useI18n();
  const titleKey = taskBudgetArtifactTitleKey(node.artifactKind);
  const title = titleKey ? t(titleKey) : node.title;
  const internal = isRuntimeArtifact(node);
  return (
    <div className={cn('ai-produced-files min-h-6 min-w-0 items-center', internal
      ? 'flex' : 'grid grid-cols-[max-content_minmax(0,1fr)] gap-2')}>
      {!internal && <span className="ai-produced-files-label inline-flex items-center gap-1 whitespace-nowrap">
        <span className="inline-flex size-4 shrink-0 items-center justify-center">
          <FileOutputIcon aria-hidden="true" />
        </span>
        {t('ai.workspace.artifact.produced')}
      </span>}
      <button
        type="button"
        className="ai-produced-file m-0 flex min-w-0 max-w-full cursor-default items-center justify-self-start gap-2 overflow-hidden px-2 py-0"
        data-ai-node-action=""
        aria-label={t('ai.workspace.details.openArtifact', { artifact: title })}
        onClick={() => onOpenArtifact?.(node)}
      >
        <span className="min-w-0 truncate">{title}</span>
        {node.sizeBytes !== null && <small className="shrink-0">{node.sizeBytes} B</small>}
      </button>
    </div>
  );
}

const APPROVAL_MARKER_TOOL_KEYS: Readonly<Record<string, LocaleKey>> = {
  exec_command: 'ai.workspace.tool.title.terminal',
  terminal_execute: 'ai.workspace.tool.title.terminal',
  run_terminal_command: 'ai.workspace.tool.title.terminal',
  read_terminal: 'ai.workspace.tool.title.readTerminal',
  wait_terminal: 'ai.workspace.tool.title.waitTerminal',
  write_terminal_input: 'ai.workspace.tool.title.writeTerminalInput',
  write_process_input: 'ai.workspace.tool.title.writeProcessInput',
  write_stdin: 'ai.workspace.tool.title.writeProcessInput',
  kill_process: 'ai.workspace.tool.title.killProcess',
  wait_process: 'ai.workspace.tool.title.checkBackgroundJob',
  read_file: 'ai.workspace.approval.action.readFile',
  list_directory: 'ai.workspace.approval.action.listDirectory',
  search_text: 'ai.workspace.approval.action.searchText',
  write_file: 'ai.workspace.approval.action.writeFile',
  edit_file: 'ai.workspace.approval.action.editFile',
  apply_patch: 'ai.workspace.approval.action.editFile',
  trash_file: 'ai.workspace.approval.action.trashFile',
  transfer_file: 'ai.workspace.tool.title.transferFile',
  probe_http: 'ai.workspace.tool.title.httpProbe',
  inspect_host: 'ai.workspace.tool.title.inspectHost',
  inspect_service: 'ai.workspace.tool.title.inspectService',
  query_logs: 'ai.workspace.tool.title.queryLogs',
  diagnose_endpoint: 'ai.workspace.tool.title.diagnoseEndpoint',
  inspect_vim_buffer: 'ai.workspace.tool.title.inspectVim',
  insert_vim_text: 'ai.workspace.tool.title.insertVim',
  save_vim_buffer: 'ai.workspace.tool.title.saveVim',
  close_vim_editor: 'ai.workspace.tool.title.closeVim',
  call_mcp_tool: 'ai.workspace.tool.title.mcp',
};

const OPAQUE_APPROVAL_TARGET_PATTERN = /^(?:(?:terminal|local|remote|target|proc|job|session)-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8,})|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;

function formatApprovalMarkerDetail(
  node: AiConversationNodeOf<'approvalMarker'>,
  t: (key: LocaleKey, values?: Record<string, string | number>) => string,
): string | null {
  const raw = (node.prompt ?? node.reason)?.trim();
  if (!raw) return null;
  const firstLine = raw.split(/\r?\n/u)[0]?.trim() ?? '';
  if (!firstLine) return null;
  if (node.status === 'expired' && /^approval expired\.?$/iu.test(firstLine)) {
    return null;
  }
  const machineMatch = /^Allow\s+([^\s?]+)(?:\s+on\s+(.+?))?(?:\s+for\s+Session\s+task\b.*)?\??$/iu.exec(firstLine);
  if (machineMatch) {
    const rawTool = machineMatch[1]?.trim() ?? '';
    const rawTarget = machineMatch[2]?.trim() ?? '';
    const toolKey = APPROVAL_MARKER_TOOL_KEYS[rawTool.toLowerCase()];
    const actionLabel = toolKey
      ? t(toolKey)
      : rawTool
        ? t('ai.workspace.approval.action.tool', { tool: rawTool })
        : null;
    const readableTarget = rawTarget && !OPAQUE_APPROVAL_TARGET_PATTERN.test(rawTarget) ? rawTarget : null;
    if (actionLabel && readableTarget) {
      return t('ai.workspace.approval.markerOnTarget', { action: actionLabel, target: readableTarget });
    }
    return actionLabel ?? readableTarget;
  }
  return firstLine;
}

function ApprovalMarkerNodeView({ node }: { readonly node: AiConversationNodeOf<'approvalMarker'> }) {
  const { t } = useI18n();
  const detail = formatApprovalMarkerDetail(node, t);
  return (
    <div className="ai-transcript-notice flex h-6 min-w-0 items-center gap-0" data-variant="approval" data-state={node.status}>
      <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
        {node.status === 'approved' ? <ShieldCheckIcon /> : <ShieldAlertIcon />}
      </span>
      <span className={AI_DISCLOSURE_TITLE_CLASS}>{t(`ai.workspace.approval.${node.status}` as LocaleKey)}</span>
      {detail && <span className="ai-transcript-notice-detail ml-1 min-w-0 flex-1 truncate">{detail}</span>}
    </div>
  );
}

function RetryNodeView({ node }: { readonly node: AiConversationNodeOf<'retry'> }) {
  const { t } = useI18n();
  const outputRecovery = node.reason === 'outputLimitContinuation';
  return (
    <div className="ai-transcript-notice flex h-6 min-w-0 items-center gap-0" data-variant="retry" role="status">
      <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
        <RefreshCwIcon />
      </span>
      <span className={AI_DISCLOSURE_TITLE_CLASS}>
        {t(outputRecovery ? 'ai.workspace.outputLimitContinuation' : 'ai.workspace.retry', { attempt: node.attempt })}
      </span>
      <span className="ai-transcript-notice-detail ml-1 min-w-0 flex-1 truncate">
        {outputRecovery ? t('ai.workspace.outputLimitContinuationDetail') : t(requestRetryMessageKey(node.reason))}
      </span>
    </div>
  );
}

function errorNodeMessage(
  node: AiConversationNodeOf<'error'>,
  t: (key: LocaleKey, values?: Record<string, string | number>) => string,
): string {
  if (node.message.startsWith('taskTokenBudgetExceeded:')) return t('ai.workspace.tokenBudget.title');
  if (node.message === 'outputLimit' || node.message.startsWith('outputLimit:') || node.message.includes('code=OUTPUT_LIMIT')) {
    return t('ai.error.outputLimit');
  }
  const translated = aiErrorMessage(node.message, t);
  if (translated !== node.message) return translated;
  return t(requestErrorMessageKey(node.message));
}

function ErrorNodeView({ node }: { readonly node: AiConversationNodeOf<'error'> }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (node.state === 'cancelled') {
    return (
      <div className="ai-transcript-notice flex h-6 min-w-0 items-center gap-0" data-variant="cancelled" role="status">
        <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
          <SquareIcon />
        </span>
        <span className={AI_DISCLOSURE_TITLE_CLASS}>{t('ai.workspace.stopped')}</span>
      </div>
    );
  }
  const summary = errorNodeMessage(node, t);
  const rawMessage = node.message.trim() ? node.message : '';
  const showRawDetails = Boolean(node.code) || (Boolean(rawMessage) && rawMessage !== summary);
  const technicalText = showRawDetails
    ? [rawMessage, node.code].filter(Boolean).join('\n')
    : '';
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="ai-turn-error ai-error-details min-w-0 max-w-full"
      role="alert"
      data-expanded={open || undefined}
    >
      <div className={cn('flex min-h-6 min-w-0 flex-wrap gap-x-2 gap-y-0.5', open ? 'items-start' : 'items-center')}>
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="plain"
              size="sm"
              className={cn(
                AI_DISCLOSURE_ROW_CLASS,
                open && 'items-start',
                open ? 'w-auto min-w-[min(220px,100%)] flex-1' : 'w-auto min-w-[min(140px,100%)] flex-1',
              )}
              aria-label={t('ai.error.details')}
              aria-expanded={open}
            />
          }
        >
          <span
            className={open
              ? 'ai-tool-row-main block min-w-0 flex-1 pl-1 -indent-1 leading-6 break-words'
              : 'ai-tool-row-main flex min-w-0 flex-1 items-center'}
          >
            <span className="inline-flex h-6 shrink-0 items-center align-top indent-0 whitespace-nowrap">
              <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
                <CircleAlertIcon />
                <ChevronDownIcon className="ai-disclosure-chevron" />
              </span>
              <span className={cn(AI_DISCLOSURE_TITLE_CLASS, 'ai-turn-error-title ai-turn-error-copy')}>
                {t('ai.requestFailed')}
              </span>
              <span className={AI_DISCLOSURE_SEPARATOR_CLASS} aria-hidden="true" />
            </span>
            <span
              className={open
                ? 'ai-disclosure-summary inline whitespace-normal break-words'
                : AI_DISCLOSURE_SUMMARY_CLASS}
              data-summary-expanded={open || undefined}
            >
              {summary}
            </span>
          </span>
        </CollapsibleTrigger>
        <div data-ai-error-actions="" className="flex shrink-0 items-center gap-2.5 empty:hidden">
          <AiFailureRecoveryButtons turnId={node.turnId} />
        </div>
      </div>
      <CollapsibleContent>
        <div className="pt-1 pl-1 has-[>[data-ai-error-details-body]:empty]:hidden">
          <div
            data-ai-error-details-body=""
            className="ai-turn-error-details flex flex-col overflow-hidden empty:hidden [overflow-wrap:anywhere]"
          >
            <AiFailureRecoveryHint turnId={node.turnId} className="ai-turn-error-overview px-3.5 py-2.5" />
            {showRawDetails && (
              <div
                data-ai-error-technical=""
                data-ai-copy-region=""
                className="ai-turn-error-technical flex min-w-0 flex-col"
              >
                <div className={cn(AI_CONTENT_HEADER_CLASS, 'ai-turn-error-technical-header gap-2 pt-1.5', !rawMessage && 'pb-1.5')}>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="ai-turn-error-technical-label shrink-0">
                      {t('ai.error.technicalDetails')}
                    </span>
                    {node.code && (
                      <Badge
                        variant="outline"
                        size="sm"
                        render={<code />}
                        className="ai-turn-error-code h-auto min-h-4 max-w-full py-0.5 font-normal whitespace-normal select-text [overflow-wrap:anywhere]"
                      >
                        {node.code}
                      </Badge>
                    )}
                  </div>
                  <AiToolCopyButton
                    text={technicalText}
                    label={t('ai.error.copyTechnicalDetails')}
                    className="static shrink-0 self-start"
                  />
                </div>
                {rawMessage && (
                  <pre
                    tabIndex={0}
                    aria-label={t('ai.error.technicalDetails')}
                    className={cn(
                      AI_CONTENT_CODE_CLASS,
                      'ai-turn-error-raw max-h-65 overflow-y-auto pt-1 pb-2 whitespace-pre-wrap outline-none select-text [overflow-wrap:anywhere]',
                    )}
                  >
                    {rawMessage}
                  </pre>
                )}
              </div>
            )}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function turnProcessDisclosureKey(node: AiConversationNodeOf<'turnProcess'>): string {
  // Tool continuations and retries change the request, not the displayed turn.
  // Remounting here restarts the panel's height animation and loses user state.
  return processDisclosureKey(node);
}

function turnProcessLabelKey(status: AiTurnProcessStatus): LocaleKey {
  switch (status) {
    case 'running':
      return 'ai.workspace.turnProcess.running';
    case 'waiting':
      return 'ai.workspace.turnProcess.waiting';
    case 'completed':
      return 'ai.workspace.turnProcess.completed';
    case 'incomplete':
      return 'ai.workspace.turnProcess.incomplete';
    case 'failed':
      return 'ai.workspace.turnProcess.failed';
    case 'cancelled':
      return 'ai.workspace.turnProcess.cancelled';
    case 'partial':
      return 'ai.workspace.turnProcess.partial';
  }
}

export function isVisibleTurnProcessChild(
  child: AiConversationNodeOf<'turnProcess'>['children'][number],
  siblings?: readonly AiConversationNodeOf<'turnProcess'>['children'][number][],
): boolean {
  if (child.kind === 'contextInjection') return isUserVisibleContextInjection(child);
  if (isHiddenTurnProcessTool(child, siblings)) return false;
  return true;
}

function turnProcessSummary(node: AiConversationNodeOf<'turnProcess'>, t: ReturnType<typeof useI18n>['t']): string {
  const counts = new Map<AiConversationNodeOf<'turnProcess'>['children'][number]['kind'], number>();
  for (const child of node.children) {
    if (!isVisibleTurnProcessChild(child, node.children)) continue;
    if (child.kind === 'error' && child.state === 'cancelled') continue;
    const kind = child.kind === 'question' ? 'tool' : child.kind;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts = [
    ['tool', 'ai.workspace.turnProcess.toolCount'],
    ['retry', 'ai.workspace.turnProcess.retryCount'],
    ['compaction', 'ai.workspace.turnProcess.compactionCount'],
    ['error', 'ai.workspace.turnProcess.errorCount'],
  ] as const;
  return parts
    .flatMap(([kind, key]) => {
      const count = counts.get(kind) ?? 0;
      return count === 0 ? [] : [t(key, { count })];
    })
    .join(t('ai.workspace.turnProcess.separator'));
}

function liveTurnProcessAction(
  node: AiConversationNodeOf<'turnProcess'>,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  if (node.status !== 'running') return null;
  for (let index = node.children.length - 1; index >= 0; index -= 1) {
    const child = node.children[index];
    if (child.kind === 'compaction' && child.state === 'running') {
      return t('ai.workspace.compaction.running');
    }
    if (child.kind === 'tool' && !isHiddenTurnProcessTool(child, node.children) && (child.state === 'running' || child.state === 'preparing' || child.state === 'approval')) {
      return toolLiveActionSummary(child, t);
    }
  }
  return null;
}

function TurnProcessDisclosure({
  node,
  onOpenArtifact,
  onOpenStoredOutput,
  renderers,
  processControlOnly = false,
  processPanelIds,
}: {
  readonly node: AiConversationNodeOf<'turnProcess'>;
  readonly onOpenStoredOutput?: (node: AiConversationNodeOf<'tool'>, artifactId: string) => void;
  readonly onOpenArtifact?: (node: AiConversationNodeOf<'artifact'>) => void;
  readonly renderers: AiConversationNodeRendererMap;
  readonly processControlOnly?: boolean;
  readonly processPanelIds?: string;
}) {
  const { t } = useI18n();
  const stateKey = turnProcessDisclosureKey(node);
  const { open, stored } = useProcessDisclosure(node);
  const previousOpen = useRef(open);
  const foldOnCompletion = processFoldsOnCompletion(node);
  const bodyRef = useRef<HTMLDivElement>(null);
  const label = t(turnProcessLabelKey(node.status));
  const liveAction = liveTurnProcessAction(node, t);
  const summary = liveAction ?? turnProcessSummary(node, t);
  const startedAtUnixMs = parseStartedAtUnixMs(node.startedAtUnixMs, node.timestamp);

  const updateOpen = (next: boolean): void => {
    storeProcessDisclosure(stateKey, { open: next, manualOpen: next });
  };

  // Measure reading intent before closing the mounted body. Moving focus or
  // removing selected text on completion would interrupt the reader.
  useLayoutEffect(() => {
    if (stored?.manualOpen === undefined) {
      storeProcessDisclosure(stateKey, { open: !foldOnCompletion || isReadingProcess(node, bodyRef.current) });
    }
  }, [foldOnCompletion, stateKey]);

  useLayoutEffect(() => {
    if (previousOpen.current === open) return;
    previousOpen.current = open;
    if (processPanelIds) setProcessPanelHeightTiming(processPanelIds, open);
  }, [open, processPanelIds]);

  return (
    <Collapsible open={open} onOpenChange={updateOpen}>
      <div
        className="ai-turn-process min-w-0 max-w-full"
        data-expanded={open || undefined}
        data-status={node.status}
        data-answer-generation={node.answerGeneration}
      >
        <CollapsibleTrigger
          {...(processControlOnly ? { 'aria-controls': processPanelIds || undefined } : {})}
          render={
            <Button
              type="button"
              variant="plain"
              size="sm"
              className={cn(AI_DISCLOSURE_ROW_CLASS, 'ai-turn-process-trigger')}
              aria-label={label}
              aria-expanded={open}
            />
          }
        >
          {node.status === 'running' ? (
            <>
              <AiProcessingStatus />
              <ElapsedTimer startedAtUnixMs={startedAtUnixMs} active withSeparator />
            </>
          ) : <>
            <span className={AI_DISCLOSURE_LEADING_CLASS} aria-hidden="true">
              <ChevronDownIcon className="ai-disclosure-chevron" />
            </span>
            <span className={AI_DISCLOSURE_TITLE_CLASS}>{label}</span>
          </>}
          {summary && (
            <>
              <span className={AI_DISCLOSURE_SEPARATOR_CLASS} aria-hidden="true" />
              <span
                className={AI_DISCLOSURE_SUMMARY_CLASS}
                data-ai-live-action={liveAction ? '' : undefined}
              >
                {summary}
              </span>
            </>
          )}
        </CollapsibleTrigger>
        <Separator className="ai-turn-process-separator" />
        {!processControlOnly && <CollapsibleContent>
          <div ref={bodyRef} className="ai-turn-process-body flex w-full min-w-0 max-w-full flex-col gap-1 box-border pt-1.5 pr-0 pb-0.5">
            {groupTurnProcessChildren(node.children).map((entry) => (
              <div
                key={entry.node.key}
                className="ai-turn-process-child min-w-0 max-w-full empty:hidden"
                data-ai-process-child={entry.node.kind}
                data-ai-process-child-key={entry.node.key}
              >
                <ConversationNodeContent
                  node={entry.node}
                  groupedTools={entry.groupedTools}
                  renderers={renderers}
                  onOpenStoredOutput={onOpenStoredOutput}
                  onOpenArtifact={onOpenArtifact}
                  inTurnProcess
                />
              </div>
            ))}
          </div>
        </CollapsibleContent>}
      </div>
    </Collapsible>
  );
}

function TurnProcessRow({
  node,
  onOpenArtifact,
  onOpenStoredOutput,
  renderers = aiConversationNodeRenderers,
  processControlOnly,
  hasResponse,
  processPanelIds,
}: AiConversationNodeRendererProps<'turnProcess'>) {
  if (!node.children.some((child) => isVisibleTurnProcessChild(child, node.children))
    && !(processControlOnly && hasResponse && !node.hasEndBoundary)) return null;
  const key = turnProcessDisclosureKey(node);
  return <TurnProcessDisclosure key={key} node={node} renderers={renderers} onOpenStoredOutput={onOpenStoredOutput} onOpenArtifact={onOpenArtifact} processControlOnly={processControlOnly} processPanelIds={processPanelIds} />;
}

export const aiConversationNodeRenderers = {
  compaction: AiCompactionStatus,
  systemPrompt: SystemPromptRow,
  contextInjection: ContextInjectionRow,
  userMessage: UserMessageNodeView,
  assistantMessage: AssistantMessageNodeView,
  reasoning: ReasoningNodeView,
  tool: ToolNodeView,
  question: ({ node }) => <AiQuestionHistory question={node.question} />,
  artifact: ArtifactNodeView,
  approvalMarker: ApprovalMarkerNodeView,
  retry: RetryNodeView,
  error: ErrorNodeView,
  turnProcess: TurnProcessRow,
  turnTail: AiTurnFooter,
} satisfies AiConversationNodeRendererMap;

export const aiAskConversationNodeRenderers = {
  ...aiConversationNodeRenderers,
  reasoning: AskReasoningNodeView,
} satisfies AiConversationNodeRendererMap;

function assertNever(value: never): never {
  throw new Error(`Unsupported AI conversation node: ${JSON.stringify(value)}`);
}

function renderNode(
  node: AiConversationNode,
  renderers: AiConversationNodeRendererMap,
  onOpenStoredOutput?: (node: AiConversationNodeOf<'tool'>, artifactId: string) => void,
  onOpenArtifact?: (node: AiConversationNodeOf<'artifact'>) => void,
  inTurnProcess = false,
  deferMessageActions = false,
  processControlOnly = false,
  hasResponse = false,
  processPanelIds?: string,
  turnProcess?: AiConversationNodeOf<'turnProcess'>,
  groupedTools?: readonly AiConversationNodeOf<'tool'>[],
): React.ReactNode {
  switch (node.kind) {
    case 'compaction':
      return React.createElement(renderers.compaction, { node, inTurnProcess });
    case 'systemPrompt':
      return React.createElement(renderers.systemPrompt, { node, renderers });
    case 'contextInjection':
      return React.createElement(renderers.contextInjection, { node, renderers });
    case 'userMessage':
      return React.createElement(renderers.userMessage, { node });
    case 'assistantMessage':
      return React.createElement(renderers.assistantMessage, { node, inTurnProcess, deferMessageActions });
    case 'reasoning':
      return React.createElement(renderers.reasoning, { node });
    case 'tool':
      if (groupedTools && groupedTools.length > 1 && renderers.tool === ToolNodeView) {
        return <AiToolGroupRow tools={groupedTools} onOpenStoredOutput={onOpenStoredOutput} />;
      }
      return React.createElement(renderers.tool, { node, onOpenStoredOutput });
    case 'question':
      return React.createElement(renderers.question, { node });
    case 'artifact':
      return React.createElement(renderers.artifact, { node, onOpenArtifact });
    case 'runtimeArtifacts':
      return null;
    case 'approvalMarker':
      return React.createElement(renderers.approvalMarker, { node });
    case 'retry':
      return React.createElement(renderers.retry, { node });
    case 'error':
      return React.createElement(renderers.error, { node });
    case 'turnProcess':
      return React.createElement(renderers.turnProcess, {
        node,
        renderers,
        onOpenStoredOutput,
        onOpenArtifact,
        processControlOnly,
        hasResponse,
        processPanelIds,
      });
    case 'turnTail':
      return React.createElement(renderers.turnTail, { node, renderers, turnProcess });
    default:
      return assertNever(node);
  }
}

export function aiConversationNodeRevision(node: AiConversationNode): string {
  const base = `${node.kind}:${node.key}:${node.lastSeq}`;
  switch (node.kind) {
    // Committed node content is immutable for a given lastSeq. Only optimistic
    // delivery and local presentation state can change without a new event.
    case 'userMessage':
      return `${base}:${node.delivery}:${node.inputKind ?? 'initial'}`;
    case 'assistantMessage':
      return `${base}:${node.state}:${node.hasTurnTail ?? false}:${node.partialReason ?? ''}`;
    case 'reasoning':
      return `${base}:${node.state}:${node.durationMs ?? ''}`;
    case 'tool': {
      const bg = node.backgroundJob
        ? `${node.backgroundJob.state}:${node.backgroundJob.exitCode ?? ''}:${node.backgroundJob.observing ? 1 : 0}:${node.backgroundJob.stopRequested ? 1 : 0}:${node.backgroundJob.observationCount}:${node.backgroundJob.output.length}:${node.backgroundJob.latestObserverToolKey}`
        : '';
      const linked = node.linkedBackgroundJob
        ? `${node.linkedBackgroundJob.observedState}:${node.linkedBackgroundJob.exitCode ?? ''}`
        : '';
      return `${base}:${node.state}:${node.recoveredByToolKey ?? ''}:${bg}:${linked}`;
    }
    case 'question':
      return `${base}:${node.question.status}:${node.lastSeq}`;
    case 'approvalMarker':
      return `${base}:${node.status}`;
    case 'error':
      return `${base}:${node.state}`;
    case 'compaction':
      return `${base}:${node.state}:${node.durationMs ?? 'unknown'}`;
    case 'turnProcess':
      return `${base}:${node.status}:${node.answerGeneration}:${node.hasStartBoundary}:${node.hasEndBoundary}:${node.hasFinalAnswer}:${node.hasInterleavedInput}:${node.children.length}:${node.children.some((child) => child.kind === 'compaction' && child.state === 'running') ? 1 : 0}`;
    case 'turnTail':
      return `${base}:${node.status}`;
    case 'systemPrompt':
    case 'contextInjection':
    case 'artifact':
    case 'runtimeArtifacts':
    case 'retry':
      return base;
    default:
      return assertNever(node);
  }
}

const ConversationNodeContent = React.memo(
  function ConversationNodeContent({
    node,
    groupedTools,
    renderers,
    onOpenStoredOutput,
    onOpenArtifact,
    inTurnProcess,
  }: {
    readonly node: AiConversationNode;
    readonly groupedTools?: readonly AiConversationNodeOf<'tool'>[];
    readonly renderers: AiConversationNodeRendererMap;
    readonly onOpenStoredOutput?: (node: AiConversationNodeOf<'tool'>, artifactId: string) => void;
    readonly onOpenArtifact?: (node: AiConversationNodeOf<'artifact'>) => void;
    readonly inTurnProcess?: boolean;
  }) {
    return renderNode(
      node,
      renderers,
      onOpenStoredOutput,
      onOpenArtifact,
      inTurnProcess,
      false,
      false,
      false,
      undefined,
      undefined,
      groupedTools,
    );
  },
  (previous, next) =>
    previous.renderers === next.renderers &&
    previous.onOpenStoredOutput === next.onOpenStoredOutput &&
    previous.onOpenArtifact === next.onOpenArtifact &&
    previous.inTurnProcess === next.inTurnProcess &&
    sameGroupedTools(previous.groupedTools, next.groupedTools) &&
    sameConversationNode(previous.node, next.node),
);

function sameConversationNode(previous: AiConversationNode, next: AiConversationNode): boolean {
  // An earlier turn can receive late usage without changing this tail's seq.
  if (previous.kind === 'turnTail' && next.kind === 'turnTail' && previous.sessionStats !== next.sessionStats) return false;
  return aiConversationNodeRevision(previous) === aiConversationNodeRevision(next);
}

function sameGroupedTools(
  previous?: readonly AiConversationNodeOf<'tool'>[],
  next?: readonly AiConversationNodeOf<'tool'>[],
): boolean {
  if (previous === next) return true;
  if (!previous || !next || previous.length !== next.length) return false;
  return previous.every((tool, index) => sameConversationNode(tool, next[index]));
}

export const AiConversationNodeSeat = React.memo(
  function AiConversationNodeSeat({
    node,
    groupedTools,
    renderers = aiConversationNodeRenderers,
    onOpenStoredOutput,
    onOpenArtifact,
    deferMessageActions = false,
    inTurnProcess = false,
    turnProcess,
    processControlOnly = false,
    hasResponse = false,
    processPanelIds,
  }: {
    readonly node: AiConversationNode;
    readonly groupedTools?: readonly AiConversationNodeOf<'tool'>[];
    readonly renderers?: AiConversationNodeRendererMap;
    readonly scrollAnchor?: boolean;
    readonly scrollItemId?: string;
    readonly scrollItemClassName?: string;
    readonly deferMessageActions?: boolean;
    readonly inTurnProcess?: boolean;
    readonly turnProcess?: AiConversationNodeOf<'turnProcess'>;
    readonly processControlOnly?: boolean;
    readonly hasResponse?: boolean;
    readonly processPanelIds?: string;
    readonly onOpenStoredOutput?: (node: AiConversationNodeOf<'tool'>, artifactId: string) => void;
    readonly onOpenArtifact?: (node: AiConversationNodeOf<'artifact'>) => void;
  }) {
    if (node.kind === 'runtimeArtifacts') return null;
    return (
      <div
        className="ai-transcript-flow-item min-w-0 max-w-full"
        data-ai-node-key={node.key}
        data-ai-node-kind={node.kind}
        data-ai-turn-id={node.turnId ?? undefined}
      >
        {renderNode(
          node,
          renderers,
          onOpenStoredOutput,
          onOpenArtifact,
          inTurnProcess,
          deferMessageActions,
          processControlOnly,
          hasResponse,
          processPanelIds,
          turnProcess,
          groupedTools,
        )}
      </div>
    );
  },
  (previous, next) =>
    previous.renderers === next.renderers &&
    previous.onOpenStoredOutput === next.onOpenStoredOutput &&
    previous.onOpenArtifact === next.onOpenArtifact &&
    previous.deferMessageActions === next.deferMessageActions &&
    previous.inTurnProcess === next.inTurnProcess &&
    previous.turnProcess === next.turnProcess &&
    previous.processControlOnly === next.processControlOnly &&
    previous.hasResponse === next.hasResponse &&
    previous.processPanelIds === next.processPanelIds &&
    sameGroupedTools(previous.groupedTools, next.groupedTools) &&
    sameConversationNode(previous.node, next.node),
);
AiConversationNodeSeat.displayName = 'AiConversationNodeSeat';

export function AiConversationNodeList({
  nodes,
  renderers = aiConversationNodeRenderers,
  onOpenStoredOutput,
  onOpenArtifact,
}: {
  readonly nodes: readonly AiConversationNode[];
  readonly renderers?: AiConversationNodeRendererMap;
  readonly onOpenStoredOutput?: (node: AiConversationNodeOf<'tool'>, artifactId: string) => void;
  readonly onOpenArtifact?: (node: AiConversationNodeOf<'artifact'>) => void;
}) {
  const processByTurn = new Map<string, AiConversationNodeOf<'turnProcess'>>();
  for (const node of nodes) {
    if (node.kind === 'turnProcess' && node.turnId) {
      processByTurn.set(`${node.sessionId}:${node.turnId}`, node);
    }
  }
  return nodes.map((node) => (
    <AiConversationNodeSeat
      key={node.key}
      node={node}
      renderers={renderers}
      onOpenStoredOutput={onOpenStoredOutput}
      onOpenArtifact={onOpenArtifact}
      turnProcess={node.kind === 'turnTail' && node.turnId ? processByTurn.get(`${node.sessionId}:${node.turnId}`) : undefined}
      scrollAnchor={node.kind === 'userMessage'}
    />
  ));
}
