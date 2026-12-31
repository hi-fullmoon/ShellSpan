import { AiComposerEditor, type ComposerEditorHandle } from './ai-composer-editor';
import type { QuoteNavigationTarget } from './ai-quote-preview-popover';
import { observeComposerToolbar } from './composer-toolbar-layout';
import { AiControlTooltip } from '../ai-control-tooltip';
import { AiCompletionPopover } from './ai-completion-popover';
import { useFileCompletion } from './use-file-completion';
import { useSkillCompletion } from './use-skill-completion';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  ArrowUpIcon,
  ChevronDownIcon,
  InfoIcon,
  ShieldCheckIcon,
  SquareIcon,
  TriangleAlertIcon,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Spinner } from '@/components/ui/spinner';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
} from '@/components/ui/input-group';
import { useI18n } from '@/hooks/useI18n';
import { cn } from '@/lib/utils';
import { formatFileMention } from '@/lib/ai/file-reference-grammar';
import { invokeListLocalDirectory, invokePickLocalFiles, isTauriRuntime } from '@/lib/ipc/tauri';
import { clipboardImageFile, isImageFile, isLocalImagePath, readLocalImageFile } from '@/lib/ai/prepare-image-files';
import { imageErrorKey } from '@/lib/ai/image-error';
import { useToast } from '@/hooks/useToast';
import { agentTerminalLeaseState } from '@/components/terminal/agent-terminal-lease-state';
import { sanitizeSingleLineTerminalCommand } from '@/lib/ai/terminal-insert';
import { insertCommandIntoTerminal } from './ai-terminal-insert';
import type { AiComposerState } from '@/lib/ai/composer-machine';
import type { AiSessionStatus } from '@/lib/ai/conversation-node';
import type { AiContextUsage, AiInboxItem, AiPendingApproval } from '@/lib/ai/session-adapter';
import type { LocaleKey } from '@/locales';
import type { AgentSessionPlanStep } from '@/types/agent-session';
import { AiApprovalSeat } from './ai-approval-panel';
import { AiQuestionSeat } from './ai-question-panel';
import { AiSkillProposalSeat } from './ai-skill-proposal-panel';
import { AiContextMeter } from './ai-context-meter';
import { AiQueueDock } from './ai-queue-dock';
import { useDocumentImport } from './use-document-import';
import { DOCUMENT_ACCEPT, IMAGE_ACCEPT, documentErrorKey, isDocumentName } from '@/lib/ai/document-import';
import { decodeDocumentMessage, encodeDocumentMessage } from '@/lib/ai/document-message';
import { assessDocumentContextBudget } from '@/lib/ai/document-budget';
import { AiDocumentAttachments } from './ai-document-attachments';
import { AiDraftAttachmentRail, UnifiedAttachmentContext } from './ai-image-draft-rail';
import { AiTaskStrip } from './ai-task-strip';
import { AiComposerAddMenu, type ComposerHistoryProps } from './ai-composer-add-menu';
import type { AiQueueMutationState, AiSessionController } from './use-ai-session-controller';
import type { WorkbenchTargetReference } from './workbench-target-picker';

export interface AiComposerSeatProps extends ComposerHistoryProps {
  readonly inputMode?: 'default' | 'supplement' | 'hidden';
  readonly mode?: 'ask' | 'agent';
  readonly imageControls?: React.ReactNode;
  readonly onPasteImages?: (files: File[]) => void | Promise<void>;
  readonly hasImages?: boolean;
  readonly imageBusy?: boolean;
  readonly imageLocked?: boolean;
  readonly phase: 'hero' | 'active';
  readonly heroQuickActions?: React.ReactNode;
  readonly status: AiSessionStatus;
  readonly defaultDraft?: string;
  readonly draft?: string;
  readonly providerLabel?: string;
  readonly modelLabel?: string;
  readonly modelControl?: React.ReactNode;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly requestOutputTokens?: number;
  readonly contextUsage?: AiContextUsage;
  readonly onCompactSession?: () => void;
  readonly compactingSession?: boolean;
  readonly compactDisabled?: boolean;
  readonly compactDisabledReason?: string;
  readonly permissionControl?: React.ReactNode;
  readonly askModeControl?: React.ReactNode;
  readonly workbenchTargets?: readonly WorkbenchTargetReference[];
  readonly selectedWorkbenchTargets?: readonly WorkbenchTargetReference[];
  readonly onSelectTarget?: (target: WorkbenchTargetReference) => void;
  readonly onMountFolder?: () => void;
  readonly workbenchFolderMounted?: boolean;
  readonly executionSurfaceControl?: React.ReactNode;
  readonly sandboxToggleControl?: React.ReactNode;
  readonly executionSurfaceNotice?: React.ReactNode;
  readonly workspaceBar?: React.ReactNode;
  readonly statusNotices?: React.ReactNode;
  readonly readOnlyDock?: React.ReactNode;
  readonly composerState?: AiComposerState;
  readonly inbox?: readonly AiInboxItem[];
  readonly taskSteps?: readonly AgentSessionPlanStep[];
  readonly taskPlanActive?: boolean;
  readonly taskStripOpen?: boolean;
  readonly onTaskStripOpenChange?: (open: boolean) => void;
  readonly subagentStrip?: React.ReactNode;
  readonly queueMutable?: boolean;
  readonly queueMutation?: AiQueueMutationState | null;
  readonly onRetryQueueMutation?: AiSessionController['retryQueueMutation'];
  readonly onDismissQueueMutation?: AiSessionController['dismissQueueMutation'];
  readonly announcement?: string | null;
  readonly pendingApproval?: AiPendingApproval | null;
  readonly pendingQuestion?: import('@/types/agent-question').AgentQuestionView | null;
  readonly questionActionCompleteDisabled?: boolean;
  readonly questionActionCompleteDisabledReason?: string;
  readonly pendingSkillProposal?: import('@/types/agent-skill').AgentSkillProposalView | null;
  readonly onResolveSkillProposal?: (input: import('@/types/agent-skill').ResolveSkillProposalInput) => Promise<void>;
  readonly onInspectSkillTarget?: (input: import('@/types/agent-skill').InspectSkillTargetInput) => Promise<import('@/types/agent-skill').SkillTargetInspection>;
  readonly onListFileReferences?: import('@/types/agent-file-reference').ListFileReferences;
  readonly onListProjectDirectories?: import('@/types/agent-file-reference').ListProjectDirectories;
  readonly onListSkills?: (root?: string) => Promise<import('@/types/agent-skill').SkillUserList>;
  readonly skillsScopeKey?: string;
  readonly attachmentScopeKey?: string;
  readonly skillsNeedsRoot?: boolean;
  readonly projectTargetLabel?: string;
  readonly onAnswerQuestion?: (input: import('@/types/agent-question').AnswerQuestionInput) => Promise<void>;
  readonly onRefreshQuestionAnswer?: (input: import('@/types/agent-question').AnswerQuestionInput) => Promise<void>;
  readonly approvalDecision?: 'approve' | 'reject' | null;
  readonly approvalError?: string | null;
  readonly approvalArguments?: unknown | null;
  readonly approvalArgumentsLoading?: boolean;
  readonly approvalArgumentsError?: string | null;
  readonly unavailableReason?: string | null;
  readonly submissionDisabled?: boolean;
  readonly availabilityHintId?: string;
  readonly onDraftChange?: (value: string) => void;
  readonly onSubmit?: (value: string) => void | Promise<void>;
  readonly onSubmitGesture?: (gesture: 'keyboard' | 'primary', accelerated: boolean) => void;
  readonly onStop?: () => void;
  readonly onEditQueueItem?: (item: AiInboxItem) => Promise<boolean> | boolean | void;
  readonly onUpdateQueueItem?: AiSessionController['updateQueueItem'];
  readonly onDiscardQueueEdit?: AiSessionController['discardQueueEdit'];
  readonly onRemoveQueueItem?: (item: AiInboxItem) => Promise<boolean> | boolean | void;
  readonly onSteerQueueItem?: (item: AiInboxItem) => void;
  readonly onResumeQueueItem?: (item: AiInboxItem) => void;
  readonly onReorderQueueLane?: (lane: AiInboxItem['lane'], orderedItemIds: readonly string[]) => void;
  readonly onOpenModel?: () => void;
  readonly onApprove?: (options?: { readonly allowForSession?: boolean; readonly allowForHost?: boolean }) => void;
  readonly onReject?: (reason?: string) => void;
  readonly onNavigateQuote?: (target: QuoteNavigationTarget) => void;
  readonly promptHistory?: readonly string[];
  readonly editorRef?: React.RefObject<ComposerEditorHandle | null>;
}

/** ShellSpan composer surface backed by the existing workspace state machine. */
export const AiComposerSeat = memo(function AiComposerSeat({
  inputMode = 'default',
  mode = 'agent',
  sessions, sessionsLoading, sessionsError, currentSessionId, onRefreshSessions, onReadSession,
  imageControls, onPasteImages, hasImages = false, imageBusy = false, imageLocked = false,
  phase,
  heroQuickActions,
  status,
  defaultDraft = '',
  draft: controlledDraft,
  modelLabel,
  modelControl,
  contextWindow,
  maxOutputTokens,
  requestOutputTokens,
  contextUsage,
  onCompactSession,
  compactingSession = false,
  compactDisabled = false,
  compactDisabledReason,
  permissionControl,
  askModeControl,
  workbenchTargets,
  selectedWorkbenchTargets,
  onSelectTarget,
  onMountFolder,
  workbenchFolderMounted = false,
  executionSurfaceControl,
  sandboxToggleControl,
  executionSurfaceNotice,
  workspaceBar,
  statusNotices,
  readOnlyDock,
  composerState,
  inbox = [],
  taskSteps = [],
  taskPlanActive = false,
  taskStripOpen,
  onTaskStripOpenChange,
  subagentStrip,
  queueMutation = null,
  onRetryQueueMutation,
  onDismissQueueMutation,
  queueMutable = true,
  announcement,
  pendingApproval,
  pendingQuestion,
  questionActionCompleteDisabled = false,
  questionActionCompleteDisabledReason,
  pendingSkillProposal,
  onResolveSkillProposal,
  onInspectSkillTarget,
  onAnswerQuestion,
  onRefreshQuestionAnswer,
  onListFileReferences,
  onListProjectDirectories,
  onListSkills,
  skillsScopeKey,
  attachmentScopeKey,
  skillsNeedsRoot,
  projectTargetLabel,
  approvalDecision = null,
  approvalError = null,
  approvalArguments = null,
  approvalArgumentsLoading = false,
  approvalArgumentsError = null,
  unavailableReason = null,
  submissionDisabled = false,
  availabilityHintId,
  onDraftChange,
  onSubmit,
  onSubmitGesture,
  onStop,
  onEditQueueItem,
  onRemoveQueueItem,
  onSteerQueueItem,
  onResumeQueueItem,
  onReorderQueueLane,
  onOpenModel,
  onApprove,
  onReject,
  onNavigateQuote,
  promptHistory = [],
  editorRef,
}: AiComposerSeatProps): React.ReactNode {
  const { t } = useI18n();
  const toast = useToast();
  const inputRegionId = useId();
  const inputExpanded = inputMode !== 'hidden';
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const toolbar = cardRef.current?.querySelector<HTMLElement>('.ai-composer-toolbar');
    if (toolbar) return observeComposerToolbar(toolbar);
  }, [inputExpanded, observeComposerToolbar]);
  const documentInputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const [localDraft, setLocalDraft] = useState(defaultDraft);
  const composingRef = useRef(false);
  const composingUntilRef = useRef(0);
  const completionAnchor = useRef<HTMLDivElement>(null);
  const rawDraft = composerState?.draft ?? controlledDraft ?? localDraft;
  const rawDraftRef = useRef(rawDraft);
  rawDraftRef.current = rawDraft;
  const attachmentOwner = JSON.stringify([mode, attachmentScopeKey, composerState?.sessionId, skillsScopeKey]);
  const queueSessionId = currentSessionId ?? composerState?.sessionId;
  const queueOwner = JSON.stringify([attachmentOwner, queueSessionId]);
  const [uncontrolledTaskStripOpen, setUncontrolledTaskStripOpen] = useState(false);
  const blockingPromptKey = pendingApproval
    ? `approval:${pendingApproval.approvalId}`
    : pendingQuestion
      ? `question:${pendingQuestion.identity.questionRequestId}`
      : pendingSkillProposal
        ? `skillProposal:${pendingSkillProposal.identity.proposalId}`
        : null;
  const lastBlockingPromptKeyRef = useRef<string | null>(blockingPromptKey);
  useEffect(() => {
    if (blockingPromptKey !== null && lastBlockingPromptKeyRef.current !== blockingPromptKey) {
      if (taskStripOpen === undefined) setUncontrolledTaskStripOpen(false);
    }
    lastBlockingPromptKeyRef.current = blockingPromptKey;
  }, [blockingPromptKey, taskStripOpen]);
  const resolvedTaskStripOpen = taskStripOpen ?? uncontrolledTaskStripOpen;
  const handleTaskStripOpenChange = (next: boolean): void => {
    if (taskStripOpen === undefined) setUncontrolledTaskStripOpen(next);
    onTaskStripOpenChange?.(next);
  };
  const attachmentOwnerRef = useRef(attachmentOwner);
  attachmentOwnerRef.current = attachmentOwner;
  const message = useMemo(() => decodeDocumentMessage(rawDraft), [rawDraft]);
  const skillHistory = useRef({ owner: attachmentOwner, selections: new Map<string, readonly string[]>() });
  if (skillHistory.current.owner !== attachmentOwner) {
    skillHistory.current = { owner: attachmentOwner, selections: new Map() };
  }
  if (message.skills?.length) {
    const selections = skillHistory.current.selections;
    selections.delete(message.text);
    selections.set(message.text, message.skills);
    while (selections.size > 64) {
      const oldest = selections.keys().next();
      if (oldest.done) break;
      selections.delete(oldest.value);
    }
  }
  const chatReferences = useRef({ owner: attachmentOwner, documents: new Map<string, (typeof message.documents)[number]>() });
  if (chatReferences.current.owner !== attachmentOwner) {
    chatReferences.current = { owner: attachmentOwner, documents: new Map() };
  }
  const quoteReferences = useRef({ owner: attachmentOwner, documents: new Map<string, (typeof message.documents)[number]>() });
  if (quoteReferences.current.owner !== attachmentOwner) {
    quoteReferences.current = { owner: attachmentOwner, documents: new Map() };
  }
  for (const document of message.documents) {
    if (document.chatTitle !== undefined) {
      const docs = chatReferences.current.documents;
      docs.delete(document.id);
      docs.set(document.id, document);
      while (docs.size > 16) {
        const oldest = docs.keys().next();
        if (oldest.done) break;
        docs.delete(oldest.value);
      }
    } else if (document.quoteLabel !== undefined) {
      const docs = quoteReferences.current.documents;
      docs.delete(document.id);
      docs.set(document.id, document);
      while (docs.size > 16) {
        const oldest = docs.keys().next();
        if (oldest.done) break;
        docs.delete(oldest.value);
      }
    }
  }
  const targetReferences = useRef<{
    owner: string;
    controlledCount: number | undefined;
    targets: Map<string, WorkbenchTargetReference>;
  }>({ owner: attachmentOwner, controlledCount: selectedWorkbenchTargets?.length, targets: new Map() });
  if (
    targetReferences.current.owner !== attachmentOwner
    || (selectedWorkbenchTargets !== undefined
      && selectedWorkbenchTargets.length === 0
      && (targetReferences.current.controlledCount ?? 0) > 0)
  ) {
    targetReferences.current = {
      owner: attachmentOwner,
      controlledCount: selectedWorkbenchTargets?.length,
      targets: new Map(),
    };
  } else {
    targetReferences.current.controlledCount = selectedWorkbenchTargets?.length;
  }
  if (selectedWorkbenchTargets) {
    for (const target of selectedWorkbenchTargets) {
      targetReferences.current.targets.set(`${target.kind}:${target.id}`, target);
    }
  }
  const resolvedTargetReferences = [...targetReferences.current.targets.values()].map((target) => ({
    label: target.label,
    kind: target.kind,
  }));
  const registerTarget = (target: WorkbenchTargetReference): void => {
    targetReferences.current.targets.set(`${target.kind}:${target.id}`, target);
    onSelectTarget?.(target);
  };
  const fileDocuments = message.documents.filter(document => document.chatTitle === undefined && document.quoteLabel === undefined);
  const missingChatTitles = message.documents.flatMap(document => document.chatTitle && !message.text.includes(document.chatTitle) ? [document.chatTitle] : []);
  const draft = missingChatTitles.length ? `${[message.text, ...missingChatTitles].filter(Boolean).join(' ')} ` : message.text;
  const running = status === 'running' || status === 'waiting';
  const waitingApproval = (mode === 'agent' || Boolean(pendingApproval)) && (Boolean(pendingApproval) || composerState?.phase === 'waitingApproval');
  const waitingQuestion = Boolean(pendingQuestion || pendingSkillProposal) || composerState?.phase === 'waitingQuestion';
  const submitting = imageBusy;
  const terminal = composerState?.terminal ?? false;
  const stopping = composerState?.phase === 'stopping';
  const unavailable = unavailableReason !== null || submissionDisabled;
  const updateRawDraft = (value: string): void => {
    rawDraftRef.current = value;
    if (composerState === undefined && controlledDraft === undefined) setLocalDraft(value);
    onDraftChange?.(value);
  };
  const promptHistoryNav = useRef<{ owner: string; index: number | null; savedDraft: string; applying: boolean }>({
    owner: attachmentOwner, index: null, savedDraft: '', applying: false,
  });
  if (promptHistoryNav.current.owner !== attachmentOwner) {
    promptHistoryNav.current = { owner: attachmentOwner, index: null, savedDraft: '', applying: false };
  }
  const updateDraft = (value: string, selectedSkill?: string): void => {
    if (!promptHistoryNav.current.applying) {
      promptHistoryNav.current.index = null;
    }
    try {
      const current = decodeDocumentMessage(rawDraftRef.current);
      const files = current.documents.filter(document => document.chatTitle === undefined && document.quoteLabel === undefined);
      const references = [...chatReferences.current.documents.values()].filter(document => document.chatTitle && value.includes(document.chatTitle));
      const quotes = [...quoteReferences.current.documents.values()].filter(document => document.quoteLabel && value.includes(document.quoteLabel));
      const skills = selectedSkill ? [...(current.skills ?? []), selectedSkill]
        : skillHistory.current.selections.get(value) ?? current.skills;
      updateRawDraft(encodeDocumentMessage(value, [...files, ...references, ...quotes], false, skills));
    }
    catch (error) { toast.error(t(documentErrorKey(error))); }
  };
  const documents = useDocumentImport(
    attachmentOwner,
    () => rawDraftRef.current, updateRawDraft, terminal || unavailable || submitting || imageLocked,
  );
  const empty = draft.trim().length === 0 && !hasImages && !message.documents.length;
  const documentBudget = useMemo(() => assessDocumentContextBudget({
    rawDraft,
    hasDocuments: message.documents.length > 0,
    contextWindow,
    maxOutputTokens,
    requestOutputTokens,
    contextUsage,
  }), [rawDraft, message.documents.length, contextWindow, maxOutputTokens, requestOutputTokens, contextUsage]);
  const documentBudgetExceeded = Boolean(documentBudget?.exceeds);
  const documentBudgetHintId = useId();
  const stopPrimary = running && (empty || unavailable || (mode === 'ask'));
  const composerDescribedBy = [
    unavailableReason ? availabilityHintId : undefined,
    documentBudgetExceeded ? documentBudgetHintId : undefined,
  ].filter(Boolean).join(' ') || undefined;
  const submitDisabled = terminal
    || stopping
    || submitting
    || documents.busy
    || documents.hasUnresolvedChatReference()
    || (!stopPrimary && documentBudgetExceeded)
    || (!stopPrimary && mode === 'ask' && running && !empty)
    || (stopPrimary
      ? onStop === undefined
      : unavailable || empty || (onSubmitGesture === undefined && onSubmit === undefined));
  const busyPreference = waitingApproval || waitingQuestion ? 'queue'
    : composerState?.preferredBusyMode ?? 'queue';
  const primaryLabel = submitting
    ? t('ai.workspace.messagePending')
    : stopPrimary
      ? t('ai.workspace.stop')
      : running || (mode === 'agent' && Boolean(composerState?.pendingSubmissions.length || composerState?.failedDrafts.length))
        ? !running || busyPreference === 'queue'
          ? t('ai.workspace.queue.action')
          : t('ai.workspace.steer.action')
        : t('ai.send');
  const queueItems = useMemo<readonly AiInboxItem[]>(() => {
    // Internal context (for example after-tool verification reminders) is
    // consumed between steps and must not briefly expand the user's queue.
    const items = inbox.filter((item) => (
      item.source === 'user' && !item.consumed && !item.startsTurn
    ));
    for (const pending of composerState?.pendingSubmissions ?? []) {
      if (pending.mode === 'start' || pending.startsTurn) continue;
      if (inbox.some((item) => (
        item.id === pending.clientOperationId
        || item.clientSubmissionId === pending.clientOperationId
      ))) continue;
      items.push({
        id: pending.clientOperationId,
        clientSubmissionId: pending.clientOperationId,
        lane: pending.mode === 'nextStep' ? 'nextStep' : 'nextTurn',
        content: pending.content,
        hasImages: pending.hasImages,
        state: 'pending',
        confirming: pending.state === 'confirming',
        waitingForAdmission: pending.state === 'queued',
        source: 'user',
      });
    }
    return [
      ...items.filter((item) => item.lane === 'nextStep'),
      ...items.filter((item) => item.lane !== 'nextStep'),
    ];
  }, [composerState?.pendingSubmissions, inbox]);

  const mutableQueue = !stopping && queueMutable && !['completed', 'cancelled'].includes(status);
  const attachmentsEnabled = inputExpanded && !terminal && !unavailable && !submitting && !imageLocked && !documents.busy;
  const addPaths = async (paths: readonly string[], kind?: 'file' | 'directory'): Promise<void> => {
    if (!attachmentsEnabled || !paths.length || attachmentOwnerRef.current !== attachmentOwner) return;
    try {
      const imagePaths = kind !== 'directory' && onPasteImages
        ? paths.filter(isLocalImagePath) : [];
      const referencePaths = paths.filter(path => !imagePaths.includes(path));
      if (imagePaths.length) {
        const files = await Promise.all(imagePaths.map(readLocalImageFile));
        if (attachmentOwnerRef.current !== attachmentOwner) return;
        await onPasteImages?.(files);
      }
      if (attachmentOwnerRef.current !== attachmentOwner) return;
      if (!referencePaths.length) return;
      if (mode === 'ask') throw new Error(t('ai.workspace.attachments.agentOnly'));
      const result = await onListFileReferences?.('', new AbortController().signal);
      const root = result?.scope?.root?.replace(/[/\\]+$/u, '').replace(/\\/gu, '/');
      if (!root || result?.scope?.target.kind !== 'local') throw new Error(t('ai.workspace.attachments.localOnly'));
      const mentions = await Promise.all(referencePaths.map(async path => {
        const normalized = path.replace(/\\/gu, '/');
        const relative = normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : null;
        if (!relative) return null;
        let resolvedKind = kind;
        if (!resolvedKind) resolvedKind = await invokeListLocalDirectory(path).then(() => 'directory' as const, () => 'file' as const);
        const mention = formatFileMention({ path: relative, kind: resolvedKind });
        return resolvedKind === 'directory' && mention?.startsWith('@"') ? `${mention}"` : mention;
      }));
      if (mentions.some(mention => !mention)) throw new Error(t('ai.workspace.attachments.outsideRoot'));
      if (attachmentOwnerRef.current !== attachmentOwner) return;
      const currentText = decodeDocumentMessage(rawDraftRef.current).text;
      updateDraft(`${currentText}${currentText && !/\s$/u.test(currentText) ? ' ' : ''}${mentions.join(' ')} `);
      completion.editor.current?.focus();
    } catch (error) {
      const message = String(error);
      toast.error(message.includes('IMAGE_') ? t(imageErrorKey(message)) : message);
    }
  };
  const addDroppedPaths = async (paths: readonly string[]) => {
    if (attachmentOwnerRef.current !== attachmentOwner) return;
    const documentPaths = paths.filter(isDocumentName);
    const otherPaths = paths.filter(path => !isDocumentName(path));
    if (documentPaths.length && !await documents.addPaths(documentPaths)) return;
    if (attachmentOwnerRef.current !== attachmentOwner) return;
    if (otherPaths.length) await addPaths(otherPaths);
  };
  const addBrowserFiles = (files: readonly File[]) => {
    if (!attachmentsEnabled) return;
    const images = files.filter(isImageFile);
    const imported = files.filter(file => !isImageFile(file));
    if (images.length && !onPasteImages) { toast.error(t('ai.workspace.images.error.model')); return; }
    const addImages = () => {
      if (images.length && attachmentOwnerRef.current === attachmentOwner) void onPasteImages?.(images);
    };
    if (imported.length) void documents.addFiles(imported).then(accepted => { if (accepted) addImages(); });
    else addImages();
  };
  const dropState = useRef({ attachmentsEnabled, addPaths: addDroppedPaths });
  dropState.current = { attachmentsEnabled, addPaths: addDroppedPaths };
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const listener = getCurrentWindow().onDragDropEvent(event => {
      if (disposed) return;
      const payload = event.payload;
      if (payload.type === 'leave') { setDragActive(false); return; }
      const rect = cardRef.current?.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      const inside = Boolean(rect && payload.position.x / scale >= rect.left && payload.position.x / scale <= rect.right && payload.position.y / scale >= rect.top && payload.position.y / scale <= rect.bottom);
      if (payload.type === 'enter' || payload.type === 'over') setDragActive(inside && dropState.current.attachmentsEnabled);
      if (payload.type === 'drop') {
        setDragActive(false);
        if (inside && dropState.current.attachmentsEnabled) void dropState.current.addPaths(payload.paths);
      }
    });
    return () => { disposed = true; void listener.then(unlisten => unlisten()); };
  }, []);
  const uploadLocalFile = () => {
    if (isTauriRuntime()) void invokePickLocalFiles().then(paths => {
      if (attachmentOwnerRef.current !== attachmentOwner) return;
      if (paths.some(path => !isDocumentName(path) && !isLocalImagePath(path))) {
        toast.error(t('ai.workspace.documents.error.format')); return;
      }
      if (!onPasteImages && paths.some(isLocalImagePath)) {
        toast.error(t('ai.workspace.images.error.model')); return;
      }
      return addDroppedPaths(paths);
    }).catch(error => toast.error(String(error)));
    else documentInputRef.current?.click();
  };
  const referenceSession = onReadSession ? (summary: import('@/lib/ai/session-adapter').AiSessionSummary) => {
    if (attachmentOwnerRef.current !== attachmentOwner) return;
    void documents.addFrom(async signal => [await onReadSession(summary, signal)], summary.title);
  } : undefined;
  const completion = useFileCompletion({ text: draft, update: updateDraft, query: mode === 'agent' ? onListFileReferences : undefined, listDirectories: onListProjectDirectories, scopeKey: attachmentOwner, needsRoot: skillsNeedsRoot, targetLabel: projectTargetLabel, disabled: !attachmentsEnabled,
    context: { agent: mode === 'agent', onUpload: uploadLocalFile, onSession: referenceSession,
      sessions, sessionsLoading, sessionsError, currentSessionId: currentSessionId ?? composerState?.sessionId, onRefreshSessions,
      workbenchTargets, onSelectTarget: onSelectTarget ? registerTarget : undefined, onMountFolder, workbenchFolderMounted },
  });
  const insertInlineTarget = (target: WorkbenchTargetReference): void => {
    registerTarget(target);
    const current = decodeDocumentMessage(rawDraftRef.current).text;
    const editor = completion.editor.current;
    const rawStart = editor ? Math.min(editor.selectionStart, current.length) : current.length;
    const rawEnd = editor ? Math.min(editor.selectionEnd, current.length) : current.length;
    const start = Math.min(rawStart, rawEnd);
    const end = Math.max(rawStart, rawEnd);
    const prefix = current.slice(0, start);
    const suffix = current.slice(end);
    const needsLeadingSpace = prefix.length > 0 && !/\s$/u.test(prefix);
    const needsTrailingSpace = !/^\s/u.test(suffix);
    const inserted = `${needsLeadingSpace ? ' ' : ''}${target.label}${needsTrailingSpace ? ' ' : ''}`;
    const next = `${prefix}${inserted}${suffix}`;
    const caret = start + inserted.length + (needsTrailingSpace ? 0 : 1);
    updateDraft(next);
    requestAnimationFrame(() => {
      completion.editor.current?.element?.focus({ preventScroll: true });
      completion.editor.current?.focus();
      completion.editor.current?.setSelectionRange(caret, caret);
    });
  };
  const skillCompletion = useSkillCompletion({ text: draft, update: updateDraft, query: mode === 'agent' ? onListSkills : undefined, scopeKey: skillsScopeKey, editor: completion.editor, disabled: Boolean(terminal || waitingApproval || waitingQuestion || unavailable || imageLocked || submitting) });
  const setComposerEditorRef = useCallback((handle: ComposerEditorHandle | null) => {
    completion.editor.current = handle;
    if (editorRef) editorRef.current = handle;
  }, [completion.editor, editorRef]);
  const wasStopping = useRef(false);
  useEffect(() => {
    if (!running || stopping || terminal || !onStop) return;
    let previous: { target: EventTarget | null; time: number } | null = null;
    const reset = () => { previous = null; };
    const keyDown = (event: KeyboardEvent) => {
      const target = event.target;
      const scope = cardRef.current?.closest('[data-slot="ai-workspace-root"]') ?? cardRef.current;
      if (!(target instanceof HTMLElement) || !scope?.contains(target)
        || target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .xterm, [data-slot="ai-approval-overlay"]')
        || document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')
        || event.defaultPrevented || event.isComposing || composingRef.current
        || Date.now() < composingUntilRef.current || event.repeat
        || event.key !== 'Escape' || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
        reset();
        return;
      }
      const now = performance.now();
      if (previous?.target === target && now - previous.time <= 500) {
        reset();
        event.preventDefault();
        onStop();
      } else previous = { target, time: now };
    };
    document.addEventListener('keydown', keyDown);
    document.addEventListener('focusin', reset);
    document.addEventListener('pointerdown', reset);
    document.addEventListener('compositionstart', reset);
    window.addEventListener('blur', reset);
    return () => {
      document.removeEventListener('keydown', keyDown);
      document.removeEventListener('focusin', reset);
      document.removeEventListener('pointerdown', reset);
      document.removeEventListener('compositionstart', reset);
      window.removeEventListener('blur', reset);
    };
  }, [running, stopping, terminal, onStop, attachmentOwner]);
  const blockedSubmitReason = submitting ? 'ai.workspace.announce.submitting'
    : mode === 'ask' && running ? 'ai.workspace.announce.askRunning' : null;
  const announcedBlock = useRef<string | null>(null);
  useEffect(() => { announcedBlock.current = null; }, [blockedSubmitReason, attachmentOwner]);
  useEffect(() => {
    if (wasStopping.current && !stopping) {
      completion.editor.current?.element?.focus({ preventScroll: true });
      completion.editor.current?.focus();
    }
    wasStopping.current = stopping;
  }, [stopping, completion.editor]);
  const submit = (gesture: 'keyboard' | 'primary', accelerated = false): void => {
    if (!documents.canSubmit()) return;
    if (submitDisabled) {
      if (gesture === 'keyboard' && !empty && blockedSubmitReason && announcedBlock.current !== blockedSubmitReason) {
        announcedBlock.current = blockedSubmitReason;
        toast.info(t(blockedSubmitReason));
      }
      return;
    }
    if (stopPrimary) {
      if (gesture === 'primary') onStop?.();
      return;
    }
    if (documentBudgetExceeded) return;
    try { encodeDocumentMessage(draft, message.documents, true, message.skills); }
    catch (error) { toast.error(t(documentErrorKey(error))); return; }
    // Focus synchronously while the user's gesture still owns focus. A later
    // receipt must never pull focus away from another control or the terminal.
    completion.editor.current?.element?.focus({ preventScroll: true });
    completion.editor.current?.focus();
    if (onSubmitGesture) onSubmitGesture(gesture, accelerated);
    else void onSubmit?.(rawDraft);
  };

  const pendingQuestionSessionId = pendingQuestion?.identity.sessionId ?? null;
  const handoffLease = useSyncExternalStore(
    agentTerminalLeaseState.subscribe,
    () => {
      const lease = agentTerminalLeaseState.findByAgentSessionId(pendingQuestionSessionId);
      return lease?.waitingForUserAction ? lease : undefined;
    },
  );
  const handoffTerminalId = handoffLease?.sessionId ?? null;
  const handleInsertHandoffCommand = useCallback((code: string): boolean => {
    if (!handoffTerminalId || !sanitizeSingleLineTerminalCommand(code)) return false;
    if (!insertCommandIntoTerminal(handoffTerminalId, code)) {
      toast.error(t('ai.workspace.question.actionInsertCommandFailed'));
      return false;
    }
    return true;
  }, [handoffTerminalId, t, toast]);

  return (
    <div
      data-slot="ai-composer-seat"
      data-composer-seat=""
      data-phase={phase}
      data-ai-mode={mode}
      data-ai-running={running && !stopping ? 'true' : undefined}
      className="ai-composer-seat @container/ai-workspace relative flex max-h-full min-h-0 w-full min-w-0 flex-col gap-[var(--ai-composer-stack-gap)] overflow-y-auto"
    >
      <div
        data-slot="ai-composer-seat-inner"
        className="mx-auto flex min-h-0 w-full min-w-0 max-w-[calc(var(--ai-composer-card-max-width)+var(--ai-shell-clearance)+var(--ai-shell-clearance))] flex-col gap-[var(--ai-composer-stack-gap)] px-[var(--ai-shell-clearance)] py-2"
      >
      {inputMode === 'supplement' && unavailableReason && (
        <Alert id={availabilityHintId} variant="info" size="sm" role="status">
          <InfoIcon aria-hidden="true" />
          <AlertDescription>{unavailableReason}</AlertDescription>
        </Alert>
      )}
      <div data-slot="ai-composer-notices" className="flex shrink-0 flex-col gap-[var(--ai-composer-stack-gap)] empty:hidden">
        {statusNotices}
        {workspaceBar}
        {mode === 'agent' && executionSurfaceNotice}
        {documentBudgetExceeded && documentBudget && (
          <Alert id={documentBudgetHintId} variant="warning" size="sm" role="alert" data-document-budget-notice="">
            <TriangleAlertIcon aria-hidden="true" />
            <AlertDescription>
              {t('ai.workspace.documents.error.contextLimit', {
                estimated: documentBudget.estimatedTokens.toLocaleString(),
                available: documentBudget.availableInputTokens.toLocaleString(),
              })}
            </AlertDescription>
          </Alert>
        )}
        <AiQuestionSeat
          key={currentSessionId}
          question={pendingQuestion}
          onAnswer={onAnswerQuestion}
          onRefresh={onRefreshQuestionAnswer}
          onOpenSettings={onOpenModel}
          onInsertToTerminal={handoffTerminalId ? handleInsertHandoffCommand : undefined}
          actionCompleteDisabled={questionActionCompleteDisabled}
          actionCompleteDisabledReason={questionActionCompleteDisabledReason}
        />
        {mode === 'agent' && (
          <AiSkillProposalSeat
            proposal={pendingSkillProposal}
            onResolve={onResolveSkillProposal}
            onInspectTarget={onInspectSkillTarget}
          />
        )}
        {(mode === 'agent' || Boolean(pendingApproval)) && <AiApprovalSeat key={`approval:${currentSessionId ?? composerState?.sessionId ?? ''}`}
          approval={!stopping && pendingApproval ? {
            ...pendingApproval, arguments: approvalArguments ?? pendingApproval.arguments,
          } : null}
          decision={approvalDecision}
          error={approvalError}
          argumentsLoading={approvalArgumentsLoading}
          argumentsError={approvalArgumentsError}
          onApprove={onApprove}
          onReject={onReject}
        />}
        {mode === 'agent' && (
          <AiTaskStrip
            steps={taskSteps}
            active={taskPlanActive && (status === 'running' || status === 'waiting')}
            open={resolvedTaskStripOpen}
            onOpenChange={handleTaskStripOpenChange}
          />
        )}
        {mode === 'agent' && subagentStrip}
        {completion.dialog}
        {mode === 'agent' && <AiQueueDock key={queueOwner}
          items={queueItems}
          sessionId={queueSessionId}
          mutation={queueMutation}
          onRetry={onRetryQueueMutation ? () => {
            const beforeDraft = rawDraftRef.current;
            void Promise.resolve(onRetryQueueMutation()).then((retried) => {
              if (!retried || rawDraftRef.current === beforeDraft) return;
              requestAnimationFrame(() => {
                const editor = completion.editor.current;
                editor?.focus();
                const end = editor?.value.length ?? 0;
                editor?.setSelectionRange(end, end);
              });
            });
          } : undefined}
          onDismiss={onDismissQueueMutation}
          running={status === 'running'}
          mutable={mutableQueue}
          resumeOnly={status === 'failed'}
          onEdit={inputExpanded && (onEditQueueItem || onRemoveQueueItem) ? item => {
            completion.dismiss();
            skillCompletion.dismiss();
            const focusEditor = () => requestAnimationFrame(() => {
              const editor = completion.editor.current;
              editor?.focus();
              const end = editor?.value.length ?? 0;
              editor?.setSelectionRange(end, end);
            });
            if (onEditQueueItem) {
              void Promise.resolve(onEditQueueItem(item)).then(recalled => {
                if (recalled !== false) focusEditor();
              });
              return;
            }
            void Promise.resolve(onRemoveQueueItem?.(item)).then(removed => {
              if (removed === false) return;
              updateRawDraft(item.content);
              focusEditor();
            });
          } : undefined}
          onRemove={onRemoveQueueItem}
          onSteer={onSteerQueueItem}
          onResume={onResumeQueueItem}
          onReorder={onReorderQueueLane}
        />}
      </div>
      {!inputExpanded && readOnlyDock}
      {inputExpanded && (
        <div id={inputRegionId} ref={completionAnchor}
          className="ai-composer-input-anchor relative flex min-h-24 min-w-0 shrink flex-col">
          <InputGroup ref={cardRef} className={cn(
            'h-auto min-h-0 flex-col items-stretch gap-0 overflow-hidden [&>.ai-composer-editor-wrap]:min-h-0 [&>.ai-composer-editor-wrap]:grid-rows-[minmax(0,1fr)]',
            dragActive && 'ring-2 ring-primary',
            !imageControls && fileDocuments.length === 0 && documents.pending.length === 0 && (phase === 'hero' ? 'pt-1.5' : 'pt-2.5'),
          )} data-composer-card="" onClick={event => {
            if (event.target === event.currentTarget) completion.editor.current?.focus();
          }} onDragOver={event => {
            if (!isTauriRuntime() && event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragActive(attachmentsEnabled); }
          }} onDragLeave={event => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragActive(false);
          }} onDrop={event => {
            if (isTauriRuntime()) return;
            event.preventDefault(); setDragActive(false);
            if (!attachmentsEnabled) return;
            addBrowserFiles(Array.from(event.dataTransfer.files));
          }}>
            {dragActive && <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-background/90 text-sm font-medium text-foreground" role="status">
              {t(mode === 'ask' ? 'ai.workspace.documents.drop' : 'ai.workspace.attachments.drop')}
            </div>}
            <AiComposerEditor
              {...completion.editorProps}
              ref={setComposerEditorRef}
              markdown={mode === 'agent'}
              {...(skillCompletion.open ? {
                'aria-controls': skillCompletion.editorProps['aria-controls'],
                'aria-expanded': true,
                'aria-activedescendant': skillCompletion.editorProps['aria-activedescendant'],
              } : {})}
              commandNames={skillCompletion.commandNames}
              onSelectionChange={() => { completion.editorProps.onSelectionChange(); skillCompletion.editorProps.onSelectionChange(); }}
              onFocus={() => { completion.editorProps.onFocus(); skillCompletion.editorProps.onFocus(); }}
              onBlur={() => { completion.editorProps.onBlur(); skillCompletion.editorProps.onBlur(); }}
              data-testid="ai-workspace-composer"
              className={cn(
                'w-full shrink overflow-y-auto pt-1 pr-3 pb-0 pl-4 [field-sizing:content] max-h-[min(336px,42vh)]',
                phase === 'hero' ? 'min-h-13' : 'min-h-7',
              )}
              aria-describedby={composerDescribedBy}
              value={draft}
              disabled={inputMode === 'supplement' && unavailable}
              chatTitles={[...chatReferences.current.documents.values()].map(document => document.chatTitle!)}
              quoteReferences={[...quoteReferences.current.documents.values()].map(document => ({
                label: document.quoteLabel!,
                text: document.text,
                sourceId: document.quoteSourceId,
              }))}
              onNavigateQuote={onNavigateQuote}
              targetReferences={resolvedTargetReferences}
              historyKey={JSON.stringify([composerState?.sessionId, skillsScopeKey])}
              onChange={updateDraft}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files);
                if (!files.length) {
                  for (const item of Array.from(event.clipboardData.items)) {
                    const file = clipboardImageFile(item);
                    if (file) files.push(file);
                  }
                }
                if (!files.length) return;
                event.preventDefault();
                if (!attachmentsEnabled) return;
                addBrowserFiles(files);
              }}
              onCompositionStart={() => {
                composingRef.current = true;
                completion.composition(true);
                skillCompletion.composition(true);
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
                completion.composition(false);
                skillCompletion.composition(false);
                composingUntilRef.current = Date.now() + 10;
              }}
              onKeyDown={(event) => {
                if (
                  event.isComposing
                  || event.keyCode === 229
                  || composingRef.current
                  || Date.now() < composingUntilRef.current
                ) return;
                if (skillCompletion.keyDown(event) || completion.keyDown(event)) return;
                if (
                  (event.key === 'ArrowUp' || event.key === 'ArrowDown')
                  && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
                  && promptHistory.length > 0
                ) {
                  const editor = completion.editor.current;
                  const collapsedSelection = !editor || editor.selectionStart === editor.selectionEnd;
                  if (collapsedSelection) {
                    const start = editor?.selectionStart ?? 0;
                    const end = editor?.selectionEnd ?? draft.length;
                    const onFirstLine = !draft.slice(0, start).includes('\n');
                    const onLastLine = !draft.slice(end).includes('\n');
                    const nav = promptHistoryNav.current;
                    if (event.key === 'ArrowUp' && onFirstLine && (nav.index !== null || draft.length === 0)) {
                      event.preventDefault();
                      const nextIndex = nav.index === null
                        ? promptHistory.length - 1
                        : Math.max(0, nav.index - 1);
                      if (nav.index === null) nav.savedDraft = draft;
                      nav.index = nextIndex;
                      const nextValue = promptHistory[nextIndex] ?? '';
                      nav.applying = true;
                      updateDraft(nextValue);
                      nav.applying = false;
                      requestAnimationFrame(() => {
                        completion.editor.current?.setSelectionRange(nextValue.length, nextValue.length);
                      });
                      return;
                    }
                    if (event.key === 'ArrowDown' && onLastLine && nav.index !== null) {
                      event.preventDefault();
                      const nextIndex = nav.index + 1;
                      const nextValue = nextIndex < promptHistory.length
                        ? (promptHistory[nextIndex] ?? '')
                        : nav.savedDraft;
                      nav.index = nextIndex < promptHistory.length ? nextIndex : null;
                      nav.applying = true;
                      updateDraft(nextValue);
                      nav.applying = false;
                      requestAnimationFrame(() => {
                        completion.editor.current?.setSelectionRange(nextValue.length, nextValue.length);
                      });
                      return;
                    }
                  }
                }
                if (event.key !== 'Enter' || event.shiftKey) return;
                event.preventDefault();
                if (event.repeat) return;
                submit('keyboard', event.metaKey || event.ctrlKey);
              }}
              placeholder={inputMode === 'supplement'
                ? t('ai.workspace.subagents.instructionsPlaceholder')
                : mode === 'ask'
                ? t('ai.workbench.composerPlaceholder')
                : t('ai.workspace.composerPlaceholder')}
            />
            {(imageControls || fileDocuments.length > 0 || documents.pending.length > 0) && <InputGroupAddon align="block-start" className="ai-image-draft-addon block min-w-0 px-3" onClick={event => event.stopPropagation()}>
              <UnifiedAttachmentContext value={true}>
              <AiDraftAttachmentRail unified count={fileDocuments.length + documents.pending.length}>
              {imageControls}
              <AiDocumentAttachments composer documents={fileDocuments} pending={documents.pending} locked={!attachmentsEnabled} onCancel={documents.cancel}
                onRemove={id => updateRawDraft(encodeDocumentMessage(draft, message.documents.filter(document => document.id !== id), true, message.skills))} />
              </AiDraftAttachmentRail>
              </UnifiedAttachmentContext>
            </InputGroupAddon>}
            <InputGroupAddon align="block-end" className="ai-composer-toolbar mt-3 min-h-10.5 min-w-0 shrink-0 justify-between gap-3 px-2 pt-0.5 pb-1.5 @max-[400px]/ai-workspace:gap-1 @max-[400px]/ai-workspace:px-[7px]" onClick={event => {
              // Portal menu clicks bubble through React without occurring inside the toolbar.
              if (!event.currentTarget.contains(event.target as Node)) return;
              if (!(event.target as HTMLElement).closest('button, [role="button"]')) completion.editor.current?.focus();
            }}>
              <div className="ai-composer-tools flex min-w-0 flex-[0_2_auto] items-center gap-1">
                <input ref={documentInputRef} type="file" accept={`${DOCUMENT_ACCEPT},${IMAGE_ACCEPT}`} multiple className="sr-only" tabIndex={-1} aria-label={t('ai.workspace.attachments.file')} onChange={event => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = '';
                  if (attachmentsEnabled && files.length) addBrowserFiles(files);
                }} />
                <AiComposerAddMenu key={attachmentOwner} disabled={!attachmentsEnabled} agent={mode === 'agent'} anchor={cardRef}
                  onAddFile={uploadLocalFile}
                  onAddFolder={() => completion.browse()}
                  workbenchTargets={workbenchTargets}
                  onSelectTarget={onSelectTarget ? insertInlineTarget : undefined}
                  onMountFolder={onMountFolder}
                  workbenchFolderMounted={workbenchFolderMounted}
                  onSkill={name => {
                    const current = decodeDocumentMessage(rawDraftRef.current).text;
                    updateDraft(`${current}${current && !/\s$/u.test(current) ? ' ' : ''}/${name} `, name);
                    requestAnimationFrame(() => { completion.editor.current?.focus(); completion.editor.current?.setSelectionRange(completion.editor.current.value.length, completion.editor.current.value.length); });
                  }}
                />
                {mode === 'ask' ? (
                  askModeControl ?? (
                    <span className="ai-composer-mode-note flex min-w-0 items-center gap-1 overflow-hidden">
                      <ShieldCheckIcon aria-hidden="true" />
                      <span className="min-w-0 truncate">{t('ai.workbench.capabilityNote')}</span>
                    </span>
                  )
                ) : permissionControl}
                {mode === 'agent' && executionSurfaceControl}
                {mode === 'agent' && sandboxToggleControl}
              </div>

              <div className="ai-composer-trailing flex min-w-0 flex-[1_1_auto] items-center justify-end gap-1.5 @max-[400px]/ai-workspace:gap-[3px]">
                {modelControl ?? (modelLabel && (
                  <AiControlTooltip controlDisabled={!onOpenModel} className="max-w-full flex-[0_1_auto]"
                    label={t('ai.workspace.model.trigger', { selection: modelLabel })}>
                  <Button
                    variant="ghost"
                    size="xs"
                    className="ai-model-trigger h-7 min-w-0 max-w-full flex-[0_1_auto] overflow-hidden pr-1.5 pl-2 @max-[400px]/ai-workspace:px-1"
                    disabled={!onOpenModel}
                    onClick={onOpenModel}
                    aria-label={t('ai.workspace.model.trigger', { selection: modelLabel })}
                  >
                    <span className="ai-model-trigger-name min-w-0 max-w-60 flex-[0_1_auto] truncate">{modelLabel}</span>
                    <ChevronDownIcon data-icon="inline-end" />
                  </Button>
                  </AiControlTooltip>
                ))}
                <AiContextMeter
                  usage={contextUsage}
                  onCompact={onCompactSession}
                  compacting={compactingSession}
                  compactDisabled={compactDisabled}
                  compactDisabledReason={compactDisabledReason}
                />
                <AiControlTooltip
                  menuOpen={submitDisabled && !waitingApproval && !unavailableReason && !terminal}
                  controlDisabled={submitDisabled}
                  label={
                    stopPrimary
                      ? t('ai.workspace.stopTooltip')
                      : waitingApproval
                      ? t('ai.workspace.approvalWaiting')
                      : unavailableReason
                        ? unavailableReason
                      : terminal
                        ? t('ai.workspace.sessionEnded')
                      : running && mode === 'agent' && !waitingQuestion
                        ? (busyPreference === 'queue'
                          ? t('ai.workspace.queue.tooltip')
                          : t('ai.workspace.steer.tooltip'))
                        : primaryLabel
                  }
                >
                  <InputGroupButton
                    variant="default"
                    size="icon-sm"
                    className="ai-composer-primary size-7 shrink-0"
                    onClick={() => submit('primary')}
                    disabled={submitDisabled}
                    aria-label={primaryLabel}
                    aria-busy={submitting || undefined}
                    aria-describedby={!stopPrimary ? composerDescribedBy : (unavailableReason ? availabilityHintId : undefined)}
                  >
                    {submitting
                      ? <Spinner aria-hidden="true" />
                      : stopPrimary
                      ? <SquareIcon className="ai-composer-stop-icon" fill="currentColor" />
                      : <ArrowUpIcon />}
                  </InputGroupButton>
                </AiControlTooltip>
              </div>
            </InputGroupAddon>
          </InputGroup>
          <AiCompletionPopover anchor={completionAnchor} fixedHeight={mode === 'agent' && (completion.open || skillCompletion.open)} onDismiss={() => {
            skillCompletion.dismiss();
            completion.dismiss();
          }}>
            {skillCompletion.panel ?? completion.panel}
          </AiCompletionPopover>
        </div>
      )}
      {phase === 'hero' && inputExpanded && heroQuickActions}
      {inputExpanded && <p className="m-0 shrink-0 text-center text-[11px] leading-4 text-muted-foreground" data-slot="ai-composer-disclaimer">
        {t('ai.workspace.composerDisclaimer')}
      </p>}
      <span className="sr-only" aria-live="polite">
        {announcement ? t(`ai.workspace.announce.${announcement}` as LocaleKey) : null}
      </span>
      </div>
    </div>
  );
});
