import { memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker';
import { BrainIcon } from 'lucide-react';
import { useI18n } from '@/hooks/useI18n';
import type { LocaleKey } from '@/locales';
import { cn } from '@/lib/utils';
import { settleUnsettledToolState } from '@/lib/ai/conversation-tool';
import type { AiConversationNode, AiConversationNodeOf, AiSessionStatus } from '@/lib/ai/conversation-node';
import type { AiActiveRetry } from '@/lib/ai/session-adapter';
import type { AiScrollAnchor } from '@/lib/ai/panel-route';
import { useConversationHistory } from './use-conversation-history';
import { AiNoticeAction } from './ai-notice-action';
import { AiProcessingStatus, AiSlowResponseContext } from './ai-processing-status';
import { MessageScroller, type MessageScrollerHandle, type MessageScrollerVisibleNode } from '../chat-primitives';
import { conversationItemId, createConversationTurnExtractor, type AiConversationTurnSummary } from '@/lib/ai/conversation-turns';
import { AiConversationTurnNav } from './ai-conversation-turn-nav';
import { AiQuoteNavigationContext, type QuoteNavigationTarget } from './ai-quote-preview-popover';
import { AiSelectionMenu } from './ai-selection-menu';
import { decodeDocumentMessage } from '@/lib/ai/document-message';
import { AiConversationNodeSeat, hasVisibleTurnProcessChildren, isVisibleTurnProcessChild, type AiConversationNodeRendererMap } from './ai-conversation-node-seat';
import { AiTurnFileBaselinesContext, useStableConversationTurnBaselines } from './ai-turn-changes-summary';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { conversationRows, type AiConversationRow } from './ai-conversation-rows';
import { isReadingProcess, processDisclosureKey, processFoldsOnCompletion, registerProcessMember, useProcessDisclosure } from './ai-process-disclosure';

const statusItemClassName = '[content-visibility:visible] [contain-intrinsic-size:none]';
const HISTORY_PAGE_SIZE = 80;
const HISTORY_MAX_WINDOW_NODES = 240;
const HISTORY_LOADING_INDICATOR_DELAY_MS = 150;
export const SLOW_RESPONSE_HINT_DELAY_MS = 15_000;
export const COLLAPSED_PROCESS_UNMOUNT_DELAY_MS = 1_200;

const PendingResponseIndicator = memo(function PendingResponseIndicator({ processing, continuing = false, slow = false }: {
  scrollItemClassName: string; processing: boolean; continuing?: boolean; slow?: boolean;
}) {
  const { t } = useI18n();
  return (
    <Marker
      className={cn('ai-turn-status inline-flex min-h-6 w-fit self-start items-center whitespace-nowrap', processing ? 'gap-0' : 'gap-1')}
      role="status"
      aria-live="polite"
      data-ai-thinking-indicator={continuing ? undefined : ''}
      data-ai-running-indicator={continuing ? '' : undefined}
      data-ai-processing={processing || undefined}
      data-ai-slow-response={slow || undefined}
    >
      {processing ? <AiProcessingStatus slow={slow} /> : <>
        <MarkerIcon><BrainIcon aria-hidden="true" /></MarkerIcon>
        <MarkerContent className="shimmer">{t(slow ? 'ai.workspace.turnProcess.slow' : 'ai.thinking.inProgress')}</MarkerContent>
      </>}
    </Marker>
  );
});

function waitingLabelKey(reason: string | undefined): LocaleKey {
  switch (reason) {
    case 'waitingForNetwork': return 'agent.session.waiting.network';
    case 'toolApprovalPending': return 'agent.session.waiting.approval';
    case 'waitingForUserQuestion': return 'agent.session.waiting.answer';
    case 'waitingForSkillProposal': return 'agent.session.waiting.skillProposal';
    case 'waitingForUserAction': return 'agent.session.waiting.action';
    case 'waitingForTool': return 'agent.session.waiting.tool';
    case 'toolSchedulerRecoveryRequired': return 'agent.session.waiting.toolRecovery';
    case 'terminalExecutionRecoveryRequired': return 'agent.session.waiting.terminalRecovery';
    case 'ephemeralInputRecoveryRequired': return 'agent.session.waiting.inputRecovery';
    case 'authorizedCallRecoveryAvailable': return 'agent.session.waiting.resume';
    default: return 'agent.session.waiting.unknown';
  }
}

const AgentWaitingIndicator = memo(function AgentWaitingIndicator({
  reason,
  activeRetry,
  wakingRetry = false,
  onWakeRetry,
}: {
  readonly reason?: string;
  readonly activeRetry?: AiActiveRetry;
  readonly wakingRetry?: boolean;
  readonly onWakeRetry?: () => void;
}) {
  const { t } = useI18n();
  const isNetworkWait = reason === 'waitingForNetwork';
  const retryAt = isNetworkWait ? activeRetry?.retryAt : undefined;
  const [now, setNow] = useState(Date.now);
  const [offline, setOffline] = useState(() => (
    typeof navigator !== 'undefined' && navigator.onLine === false
  ));
  useEffect(() => {
    if (!isNetworkWait) return;
    const syncOnline = () => setOffline(typeof navigator !== 'undefined' && navigator.onLine === false);
    syncOnline();
    window.addEventListener('online', syncOnline);
    window.addEventListener('offline', syncOnline);
    return () => {
      window.removeEventListener('online', syncOnline);
      window.removeEventListener('offline', syncOnline);
    };
  }, [isNetworkWait]);
  useEffect(() => {
    setNow(Date.now());
    if (retryAt === undefined || retryAt <= Date.now()) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= retryAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAt]);

  const seconds = retryAt !== undefined ? Math.max(0, Math.ceil((retryAt - now) / 1000)) : 0;
  let label: string;
  if (isNetworkWait && offline) {
    label = t('agent.session.waiting.networkOffline');
  } else if (isNetworkWait && activeRetry && seconds > 0) {
    label = activeRetry.maxAttempts !== undefined
      ? t('agent.session.waiting.networkCountdownProgress', {
          seconds,
          attempt: activeRetry.attempt,
          maxAttempts: activeRetry.maxAttempts,
        })
      : t('agent.session.waiting.networkCountdown', { seconds });
  } else {
    label = t(waitingLabelKey(reason));
  }

  const showRetryNow = isNetworkWait && Boolean(onWakeRetry);
  const marker = (
    <Marker
      className="ai-turn-status inline-flex min-h-6 max-w-full w-fit self-start items-center gap-1"
      role="status"
      aria-live="polite"
      data-ai-running-indicator=""
    >
      <MarkerContent className={reason === 'terminalExecutionRecoveryRequired' ? undefined : 'shimmer'}>
        {label}
      </MarkerContent>
    </Marker>
  );
  if (!showRetryNow) return marker;
  return (
    <div className="inline-flex max-w-full flex-wrap items-center gap-2 self-start">
      {marker}
      <AiNoticeAction
        data-ai-wake-retry=""
        className="text-xs"
        disabled={wakingRetry}
        aria-busy={wakingRetry || undefined}
        onClick={onWakeRetry}
      >
        {wakingRetry ? t('ai.error.recovery.retrying') : t('agent.session.waiting.retryNow')}
      </AiNoticeAction>
    </div>
  );
});

function followKey(nodes: readonly AiConversationNode[], throughSeq: number | null): string {
  const last = nodes[nodes.length - 1];
  const contentRevision =
    last?.kind === 'assistantMessage'
      ? last.blocks.reduce((sum, block) => (block.type === 'text' || block.type === 'reasoning' ? sum + block.text.length : sum), 0)
      : last?.kind === 'reasoning'
        ? last.content.length
        : 0;
  return `${throughSeq ?? 'uncommitted'}:${last?.key ?? 'empty'}:${last?.lastSeq ?? 0}:${contentRevision}`;
}

const ConversationRow = memo(function ConversationRow({
  indicator,
  process,
  processMember,
  groupedTools,
  panelId,
  ...props
}: ComponentProps<typeof AiConversationNodeSeat> & Omit<AiConversationRow, 'node' | 'processChildKeys'> & { indicator?: ReactNode; panelId: string }) {
  const { open } = useProcessDisclosure(processMember ? process : undefined);
  const ref = useRef<HTMLDivElement>(null);
  const processRef = useRef(process);
  processRef.current = process;
  const processKey = process && processDisclosureKey(process);
  const isCollapsedMember = Boolean(processMember && !open);
  const [bodyMounted, setBodyMounted] = useState(() => !isCollapsedMember);
  if (!isCollapsedMember && !bodyMounted) {
    setBodyMounted(true);
  }
  useEffect(() => {
    if (!isCollapsedMember || !bodyMounted) return;
    const timer = setTimeout(() => {
      if (processRef.current && isReadingProcess(processRef.current, ref.current)) return;
      setBodyMounted(false);
    }, COLLAPSED_PROCESS_UNMOUNT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [bodyMounted, isCollapsedMember, processKey]);
  useLayoutEffect(() => {
    if (process && processMember && bodyMounted && ref.current) return registerProcessMember(process, ref.current);
  }, [bodyMounted, processKey, processMember]);
  return (
    <Collapsible
      className={cn(
        'ai-conversation-row flex min-w-0 flex-col',
        props.node.kind === 'userMessage' ? 'gap-3' : 'gap-4',
      )}
      open={!processMember || open}
      data-ai-process-owner={processMember ? process?.key : undefined}
    >
      <CollapsibleContent id={panelId} keepMounted className="ai-conversation-row-panel">
        <div ref={ref} className="ai-conversation-row-body" data-ai-process-child={processMember ? props.node.kind : undefined}
          data-ai-process-child-key={processMember ? props.node.key : undefined}>
          {bodyMounted && <AiConversationNodeSeat {...props} inTurnProcess={processMember}
            groupedTools={groupedTools}
            turnProcess={props.node.kind === 'turnTail' ? process : undefined}
            processControlOnly={props.node.kind === 'turnProcess'} />}
        </div>
      </CollapsibleContent>
      {indicator && (props.node.kind === 'turnTail' ? <div className="ml-1.5">{indicator}</div> : indicator)}
    </Collapsible>
  );
});

export interface AiConversationHandle {
  readonly scrollToQuote: (target: QuoteNavigationTarget) => boolean;
}

export interface AiConversationProps {
  readonly nodes: readonly AiConversationNode[];
  readonly renderers?: AiConversationNodeRendererMap;
  readonly runningIndicator?: 'agent' | 'ask' | 'none';
  readonly pending?: boolean;
  readonly submittedOperationId?: string;
  readonly imageSubmissionId?: string;
  readonly status: AiSessionStatus;
  readonly statusReason?: string;
  readonly activeRetry?: AiActiveRetry;
  readonly wakingRetry?: boolean;
  readonly onWakeRetry?: () => void;
  readonly throughSeq: number | null;
  readonly initialAnchor?: AiScrollAnchor;
  readonly onAnchorChange?: (anchor: AiScrollAnchor) => void;
  readonly onOpenStoredOutput?: (node: AiConversationNodeOf<'tool'>, artifactId: string) => void;
  readonly onOpenArtifact?: (node: AiConversationNodeOf<'artifact'>) => void;
  readonly canLoadOlder?: boolean;
  readonly loadingOlder?: boolean;
  readonly onLoadOlder?: () => void;
  readonly showTurnNavigation?: boolean;
  readonly onQuoteSelection?: (selectedText: string, sourceId?: string) => void;
  readonly conversationRef?: RefObject<AiConversationHandle | null>;
}

const QUOTE_HIGHLIGHT_DURATION_MS = 1600;
const QUOTE_BLOCK_SELECTOR = 'p, li, pre, blockquote, tr, h1, h2, h3, h4, h5, h6';

function normalizeQuoteLookupText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function extractNodeSearchableText(node: AiConversationNode): string {
  switch (node.kind) {
    case 'assistantMessage':
      return node.blocks
        .flatMap((block) => (block.type === 'text' || block.type === 'reasoning' ? [block.text] : []))
        .join('\n');
    case 'userMessage':
      return decodeDocumentMessage(node.content).text;
    case 'reasoning':
      return node.content;
    case 'tool':
      return [
        node.title,
        node.summary,
        node.error,
        typeof node.output === 'string' ? node.output : null,
      ].filter(Boolean).join('\n');
    case 'error':
      return [node.message, node.code].filter(Boolean).join('\n');
    default:
      return '';
  }
}

export function resolveQuoteTargetNode(
  allNodes: readonly AiConversationNode[],
  target: QuoteNavigationTarget,
): { readonly nodeKey: string; readonly itemId: string } | null {
  const flatCandidates: Array<{ readonly node: AiConversationNode; readonly jumpKey: string; readonly itemId: string }> = [];
  for (const node of allNodes) {
    if (node.kind === 'turnProcess') {
      for (const child of node.children) {
        flatCandidates.push({ node: child, jumpKey: node.key, itemId: conversationItemId(child) });
      }
      flatCandidates.push({ node, jumpKey: node.key, itemId: conversationItemId(node) });
    } else {
      flatCandidates.push({ node, jumpKey: node.key, itemId: conversationItemId(node) });
    }
  }

  if (target.sourceId) {
    const exact = flatCandidates.find(
      (entry) => entry.itemId === target.sourceId || entry.node.key === target.sourceId,
    );
    if (exact) {
      return { nodeKey: exact.jumpKey, itemId: exact.itemId };
    }
  }

  const normalized = normalizeQuoteLookupText(target.text);
  if (!normalized) return null;
  const needles = [normalized, normalized.slice(0, 64)].filter((value) => value.length >= 2);
  for (const needle of needles) {
    for (let index = flatCandidates.length - 1; index >= 0; index -= 1) {
      const entry = flatCandidates[index];
      // Skip user messages that themselves only carry this quote as an inline reference.
      if (entry.node.kind === 'userMessage') {
        const decoded = decodeDocumentMessage(entry.node.content);
        if (decoded.documents.some((doc) => doc.quoteLabel !== undefined && doc.text === target.text)) {
          continue;
        }
      }
      const haystack = normalizeQuoteLookupText(extractNodeSearchableText(entry.node));
      if (haystack && haystack.includes(needle)) {
        return { nodeKey: entry.jumpKey, itemId: entry.itemId };
      }
    }
  }
  return null;
}

function findQuoteHighlightElement(row: HTMLElement, quoteText: string): HTMLElement {
  const normalized = normalizeQuoteLookupText(quoteText);
  if (!normalized) return row;
  const firstLine = normalizeQuoteLookupText(quoteText.split(/\r?\n/u)[0] ?? '');
  const needles = [normalized, firstLine, normalized.slice(0, 48)].filter((value) => value.length >= 2);
  const blocks = Array.from(row.querySelectorAll<HTMLElement>(QUOTE_BLOCK_SELECTOR));
  for (const needle of needles) {
    const matches = blocks.filter((block) => normalizeQuoteLookupText(block.textContent ?? '').includes(needle));
    if (matches.length > 0) {
      // Pick the innermost matching block (not an ancestor of another match).
      const innermost = matches.find(
        (candidate) => !matches.some((other) => other !== candidate && candidate.contains(other)),
      );
      return innermost ?? matches[0];
    }
  }
  return row.querySelector<HTMLElement>('.ai-message-bubble-content') ?? row;
}

const ACTIVE_WAITING_TOOL_REASONS = new Set([
  'toolApprovalPending',
  'authorizedCallRecoveryAvailable',
]);

function normalizeInactiveProcessNode<Node extends AiConversationNode>(
  node: Node,
  status: AiSessionStatus,
  statusReason?: string | null,
): Node {
  if (status === 'running') return node;
  if (node.kind === 'compaction' && node.state === 'running') {
    return { ...node, state: 'cancelled', durationMs: null };
  }
  if (node.kind === 'tool') {
    if (status === 'waiting') {
      if (statusReason && ACTIVE_WAITING_TOOL_REASONS.has(statusReason)) {
        return node;
      }
      return node.state === 'running'
        ? { ...node, state: settleUnsettledToolState(node) }
        : node;
    }
    const settledState = settleUnsettledToolState(node);
    if (settledState !== node.state) {
      return { ...node, state: settledState };
    }
  }
  if (status !== 'waiting') {
    if (node.kind === 'reasoning' && (node.state === 'streaming' || node.state === 'settled')) {
      return { ...node, state: 'interrupted' };
    }
    if (node.kind === 'assistantMessage' && node.state === 'streaming') {
      return {
        ...node,
        state: status === 'failed' || status === 'cancelled' ? status : 'interrupted',
        partialReason: node.partialReason ?? 'interrupted',
      };
    }
  }
  return node;
}

export const AiConversation = memo(function AiConversation({
  nodes: projectedNodes,
  renderers,
  runningIndicator = 'agent',
  pending = false,
  status,
  statusReason,
  activeRetry,
  wakingRetry = false,
  onWakeRetry,
  throughSeq,
  initialAnchor,
  onAnchorChange,
  onOpenStoredOutput,
  onOpenArtifact,
  canLoadOlder = false,
  loadingOlder = false,
  onLoadOlder,
  showTurnNavigation = false,
  onQuoteSelection,
  conversationRef,
}: AiConversationProps): React.ReactNode {
  const { t } = useI18n();
  const panelPrefix = useId();
  const stageRef = useRef<HTMLDivElement>(null);
  // Keep in-turn compactions inside their turn process so they stay in
  // chronological order and fold on completion; standalone preparation remains
  // directly visible before a turn has other visible process steps.
  const allNodes = useMemo(
    () =>
      projectedNodes.flatMap((node): AiConversationNode[] => {
        if (node.kind !== 'turnProcess') {
          return [normalizeInactiveProcessNode(node, status, statusReason)];
        }
        let changed = false;
        const normalizedChildren = node.children.map((child) => {
          const normalized = normalizeInactiveProcessNode(child, status, statusReason);
          if (normalized !== child) changed = true;
          return normalized;
        });
        const compactions = normalizedChildren.filter((child) => child.kind === 'compaction');
        if (compactions.length === 0) {
          return [changed ? { ...node, children: normalizedChildren } : node];
        }
        const nonCompactionChildren = normalizedChildren.filter((child) => child.kind !== 'compaction');
        const keepInProcess = processFoldsOnCompletion(node)
          || nonCompactionChildren.some((child) => isVisibleTurnProcessChild(child, normalizedChildren));
        if (keepInProcess) {
          return [changed ? { ...node, children: normalizedChildren } : node];
        }
        return [
          {
            ...node,
            children: nonCompactionChildren,
            childKeys: nonCompactionChildren.map((child) => child.key),
          },
          ...compactions,
        ];
      }),
    [projectedNodes, status, statusReason],
  );
  const running = status === 'running' || status === 'waiting';
  const submitting = allNodes.some(node => node.kind === 'userMessage'
    && (node.delivery === 'pending' || node.delivery === 'confirming' || node.delivery === 'unconfirmed'));
  let latestTurnIndex = -1;
  for (let index = allNodes.length - 1; index >= 0; index -= 1) {
    const node = allNodes[index];
    if (node.kind === 'userMessage' && node.inputKind !== 'steer') {
      latestTurnIndex = index;
      break;
    }
  }
  const latestTurnNode = latestTurnIndex >= 0 ? allNodes[latestTurnIndex] : undefined;
  const latestTurnKey = latestTurnNode ? conversationItemId(latestTurnNode) : undefined;
  let latestUserIndex = -1;
  for (let index = allNodes.length - 1; index >= 0; index -= 1) {
    const node = allNodes[index];
    if (node?.kind === 'userMessage' && node.delivery === 'committed') {
      latestUserIndex = index;
      break;
    }
  }
  const visibleResponseStarted = allNodes
    .slice(latestUserIndex + 1)
    .some(
      (node) =>
        node.kind === 'reasoning' ||
        node.kind === 'question' ||
        node.kind === 'error' ||
        (node.kind === 'assistantMessage' && node.blocks.some((block) => block.type === 'text' && block.text.length > 0)),
    );
  const latestProcess = [...allNodes.slice(latestUserIndex + 1)].reverse().find((node) => node.kind === 'turnProcess');
  const generating = pending || submitting || (status === 'running' && !latestProcess?.hasEndBoundary);
  // Top-align only active or newly submitted turns; opening a completed
  // historical conversation still starts at the bottom unless restoring an anchor.
  const [anchorState, setAnchorState] = useState<{ latestTurnKey?: string; activeAnchorKey?: string }>(() => ({
    latestTurnKey,
    activeAnchorKey: generating ? latestTurnKey : undefined,
  }));
  const activeAnchorKey = anchorState.latestTurnKey !== latestTurnKey
    ? (generating ? latestTurnKey : undefined)
    : anchorState.activeAnchorKey;
  if (anchorState.latestTurnKey !== latestTurnKey || anchorState.activeAnchorKey !== activeAnchorKey) {
    setAnchorState({ latestTurnKey, activeAnchorKey });
  }
  const { nodes, startIndex, hasNewer, saveAnchor, revealOlder, revealNewer, resumeFollowing, jumpToNode } = useConversationHistory(
    allNodes,
    HISTORY_PAGE_SIZE,
    initialAnchor,
    onAnchorChange,
    onLoadOlder,
    activeAnchorKey,
    { alignToTurn: true, maxWindowNodes: HISTORY_MAX_WINDOW_NODES },
  );
  const scrollerRef = useRef<MessageScrollerHandle>(null);
  const pendingJumpRef = useRef<{
    readonly itemId: string;
    readonly behavior: ScrollBehavior;
    readonly quoteText?: string;
  } | null>(null);
  const highlightCleanupRef = useRef<{ element: HTMLElement | null; timer: ReturnType<typeof setTimeout> | null }>({
    element: null,
    timer: null,
  });
  const allNodesRef = useRef(allNodes);
  allNodesRef.current = allNodes;
  const optimisticTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [visiblePosition, setVisiblePosition] = useState<MessageScrollerVisibleNode | null>(null);
  const [optimisticTurnIndex, setOptimisticTurnIndex] = useState<number | null>(null);
  const [turnExtractor] = useState(createConversationTurnExtractor);
  const turnProjection = useMemo(
    () => (showTurnNavigation ? turnExtractor.extract(allNodes) : null),
    [allNodes, showTurnNavigation, turnExtractor],
  );
  const turnProjectionRef = useRef(turnProjection);
  const hasNewerRef = useRef(hasNewer);
  const jumpToNodeRef = useRef(jumpToNode);
  useLayoutEffect(() => {
    turnProjectionRef.current = turnProjection;
    hasNewerRef.current = hasNewer;
    jumpToNodeRef.current = jumpToNode;
  }, [hasNewer, jumpToNode, turnProjection]);
  const clearQuoteHighlight = useCallback(() => {
    const active = highlightCleanupRef.current;
    if (active.timer !== null) {
      clearTimeout(active.timer);
      active.timer = null;
    }
    if (active.element) {
      active.element.removeAttribute('data-ai-quote-highlight');
      active.element = null;
    }
  }, []);

  const highlightQuotedRow = useCallback((itemId: string, quoteText: string, behavior: ScrollBehavior) => {
    const stage = stageRef.current;
    if (!stage) return;
    const row = Array.from(stage.querySelectorAll<HTMLElement>('[data-message-id]'))
      .find((element) => element.getAttribute('data-message-id') === itemId);
    if (!row) return;
    const target = findQuoteHighlightElement(row, quoteText);
    if (target !== row && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior, block: 'center', inline: 'nearest' });
    }
    clearQuoteHighlight();
    // Trigger reflow so clicking the same quote repeatedly replays the flash animation.
    void target.offsetWidth;
    target.setAttribute('data-ai-quote-highlight', 'true');
    highlightCleanupRef.current.element = target;
    highlightCleanupRef.current.timer = setTimeout(() => {
      if (highlightCleanupRef.current.element === target) {
        target.removeAttribute('data-ai-quote-highlight');
        highlightCleanupRef.current.element = null;
      }
      highlightCleanupRef.current.timer = null;
    }, QUOTE_HIGHLIGHT_DURATION_MS);
  }, [clearQuoteHighlight]);

  useEffect(() => () => {
    if (optimisticTimerRef.current !== null) clearTimeout(optimisticTimerRef.current);
    clearQuoteHighlight();
  }, [clearQuoteHighlight]);
  const handleVisibleNodeChange = useCallback((next: MessageScrollerVisibleNode) => {
    setVisiblePosition(next);
    setOptimisticTurnIndex((current) => {
      const projection = turnProjectionRef.current;
      if (current === null || !projection) return current;
      const resolved = next.atBottom && !hasNewerRef.current
        ? projection.turns.length - 1
        : projection.nodeKeyToTurnIndex.get(next.nodeKey);
      if (resolved === current) {
        if (optimisticTimerRef.current !== null) {
          clearTimeout(optimisticTimerRef.current);
          optimisticTimerRef.current = null;
        }
        return null;
      }
      return current;
    });
  }, []);
  const handleSelectTurn = useCallback((turn: AiConversationTurnSummary) => {
    if (optimisticTimerRef.current !== null) clearTimeout(optimisticTimerRef.current);
    setOptimisticTurnIndex(turn.index);
    optimisticTimerRef.current = setTimeout(() => {
      optimisticTimerRef.current = null;
      setOptimisticTurnIndex(null);
    }, 450);
    const shiftedWindow = jumpToNodeRef.current(turn.nodeKey);
    if (!shiftedWindow) {
      const scrolled = scrollerRef.current?.scrollToItem(turn.itemId, { behavior: 'smooth' });
      if (scrolled) {
        pendingJumpRef.current = null;
        return;
      }
    }
    pendingJumpRef.current = { itemId: turn.itemId, behavior: 'instant' };
  }, []);
  const handleScrollToQuote = useCallback((target: QuoteNavigationTarget): boolean => {
    const resolved = resolveQuoteTargetNode(allNodesRef.current, target);
    if (!resolved) return false;
    const shiftedWindow = jumpToNodeRef.current(resolved.nodeKey);
    if (!shiftedWindow) {
      const scrolled = scrollerRef.current?.scrollToItem(resolved.itemId, { behavior: 'smooth' });
      if (scrolled) {
        pendingJumpRef.current = null;
        highlightQuotedRow(resolved.itemId, target.text, 'smooth');
        return true;
      }
    }
    pendingJumpRef.current = { itemId: resolved.itemId, behavior: 'instant', quoteText: target.text };
    return true;
  }, [highlightQuotedRow]);

  useImperativeHandle(conversationRef, () => ({
    scrollToQuote: handleScrollToQuote,
  }), [handleScrollToQuote]);

  useLayoutEffect(() => {
    const pendingJump = pendingJumpRef.current;
    if (!pendingJump) return;
    if (scrollerRef.current?.scrollToItem(pendingJump.itemId, { behavior: pendingJump.behavior })) {
      pendingJumpRef.current = null;
      if (pendingJump.quoteText) {
        highlightQuotedRow(pendingJump.itemId, pendingJump.quoteText, pendingJump.behavior);
      }
    }
  }, [highlightQuotedRow, nodes]);
  const turnCount = turnProjection?.turns.length ?? 0;
  const activeTurnIndex = useMemo(() => {
    if (!turnProjection || turnCount === 0) return 0;
    if (optimisticTurnIndex !== null && optimisticTurnIndex >= 0 && optimisticTurnIndex < turnCount) {
      return optimisticTurnIndex;
    }
    if (!visiblePosition) return turnCount - 1;
    if (visiblePosition.atBottom && !hasNewer) return turnCount - 1;
    return turnProjection.nodeKeyToTurnIndex.get(visiblePosition.nodeKey) ?? (turnCount - 1);
  }, [hasNewer, optimisticTurnIndex, turnCount, turnProjection, visiblePosition]);
  const [showLoadingOlderLabel, setShowLoadingOlderLabel] = useState(false);
  useEffect(() => {
    if (!loadingOlder) {
      setShowLoadingOlderLabel(false);
      return;
    }
    const timer = setTimeout(() => setShowLoadingOlderLabel(true), HISTORY_LOADING_INDICATOR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [loadingOlder]);
  const hasOlder = startIndex > 0 || canLoadOlder;
  const rows = useMemo(() => conversationRows(nodes), [nodes]);
  const footerTurns = new Set(
    allNodes.flatMap((node) => (node.kind === 'turnProcess' && node.hasStartBoundary ? [`${node.sessionId}:${node.turnId}`] : [])),
  );
  const showAskThinking = (running || pending) && runningIndicator === 'ask' && !visibleResponseStarted;
  const processResponseStarted = latestProcess ? hasVisibleTurnProcessChildren(latestProcess) : false;
  const showAgentThinking =
    status === 'running' &&
    runningIndicator === 'agent' &&
    (latestUserIndex >= 0 || Boolean(latestProcess?.hasStartBoundary)) &&
    !visibleResponseStarted &&
    !processResponseStarted &&
    !latestProcess?.hasEndBoundary;
  const lastNode = allNodes[allNodes.length - 1];
  const latestProcessRunning = latestProcess?.status === 'running' && !latestProcess.hasEndBoundary;
  const sameActiveTurn = Boolean(
    latestProcessRunning
    && lastNode
    && lastNode.sessionId === latestProcess.sessionId
    && lastNode.turnId === latestProcess.turnId,
  );
  const processingAtTail =
    (lastNode?.kind === 'turnProcess' && lastNode.status === 'running'
      && hasVisibleTurnProcessChildren(lastNode))
    || (sameActiveTurn && lastNode?.kind === 'assistantMessage'
      && (lastNode.state === 'streaming' || (processResponseStarted && lastNode.partialReason !== undefined)))
    || (sameActiveTurn && processResponseStarted
      && (lastNode?.kind === 'artifact' || lastNode?.kind === 'compaction'));
  const compacting = allNodes.some(
    (node) =>
      (node.kind === 'compaction' && node.state === 'running')
      || (node.kind === 'turnProcess'
        && node.children.some((child) => child.kind === 'compaction' && child.state === 'running')),
  );
  const hasRunningTool = Boolean(latestProcess?.children.some(node => node.kind === 'tool' && node.state === 'running'));
  const activeFollowKey = followKey(nodes, throughSeq);
  const trackSlowModelResponse = (status === 'running' || showAskThinking)
    && !compacting
    && !hasRunningTool
    && runningIndicator !== 'none';
  const [slowResponse, setSlowResponse] = useState(false);
  useEffect(() => {
    setSlowResponse(false);
    if (!trackSlowModelResponse) return;
    const timer = setTimeout(() => setSlowResponse(true), SLOW_RESPONSE_HINT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [activeFollowKey, trackSlowModelResponse]);
  const stalledMidStream = slowResponse
    && status === 'running'
    && runningIndicator === 'agent'
    && sameActiveTurn
    && lastNode?.kind === 'assistantMessage'
    && (lastNode.state === 'streaming' || (processResponseStarted && lastNode.partialReason !== undefined));
  const showAgentProcessing = (status === 'running' && runningIndicator === 'agent' && !processingAtTail && !compacting)
    || stalledMidStream;
  // Keep the trailing status in the last message row. A separate status item
  // would hide an inserted user row from the primitive's append detection.
  const indicator =
    showAskThinking || showAgentProcessing ? (
      <PendingResponseIndicator processing={showAgentProcessing} continuing={showAgentProcessing && !showAgentThinking}
        slow={slowResponse} scrollItemClassName={statusItemClassName} />
    ) : status === 'waiting' && runningIndicator === 'agent' ? (
      <AgentWaitingIndicator
        reason={statusReason}
        activeRetry={activeRetry}
        wakingRetry={wakingRetry}
        onWakeRetry={onWakeRetry}
      />
    ) : null;
  const turnFileBaselines = useStableConversationTurnBaselines(allNodes);
  return (
    <AiSlowResponseContext.Provider value={slowResponse && !stalledMidStream}>
    <AiTurnFileBaselinesContext.Provider value={turnFileBaselines}>
    <AiQuoteNavigationContext.Provider value={handleScrollToQuote}>
      <div
        ref={stageRef}
        data-slot="ai-conversation-stage"
        className="@container/ai-conversation relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
      <AiSelectionMenu containerRef={stageRef} onQuoteSelection={onQuoteSelection} />
      {showTurnNavigation && turnProjection && (
        <AiConversationTurnNav
          turns={turnProjection.turns}
          activeTurnIndex={activeTurnIndex}
          onSelectTurn={handleSelectTurn}
        />
      )}
      <MessageScroller
      className="min-h-0 flex-1"
      contentClassName="ai-conversation-content mx-auto min-w-0 w-[min(calc(100%-var(--ai-shell-clearance)-var(--ai-transcript-extra-inset)-var(--ai-shell-clearance)-var(--ai-transcript-extra-inset)),var(--ai-chat-content-max-width))] gap-0 px-0 pt-0 pb-7"
      followKey={activeFollowKey}
      turnAnchorKey={activeAnchorKey}
      generating={generating}
      ariaLabel={t('ai.conversation')}
      initialAnchor={initialAnchor}
      onAnchorChange={saveAnchor}
      onVisibleNodeChange={showTurnNavigation ? handleVisibleNodeChange : undefined}
      onFollowLatest={resumeFollowing}
      scrollerRef={scrollerRef}
      hasOlder={hasOlder}
      hasNewer={hasNewer}
      loadingOlder={loadingOlder}
      onAutoLoadOlder={revealOlder}
      onAutoLoadNewer={revealNewer}
      header={
        hasOlder && (
          <div className="ai-load-older flex justify-center py-1">
            <Button variant="ghost" size="sm" disabled={loadingOlder} onClick={() => revealOlder()}>
              {showLoadingOlderLabel ? t('common.loading') : t('ai.workspace.loadOlder')}
            </Button>
          </div>
        )
      }
    >
      {rows.map(({ node, process, processMember, groupedTools, processChildKeys }, index) => (
        <ConversationRow
          key={conversationItemId(node)}
          node={node}
          renderers={renderers}
          process={process}
          processMember={processMember}
          groupedTools={groupedTools}
          panelId={`${panelPrefix}:${node.key}`}
          processPanelIds={node.kind === 'turnProcess'
            ? (processChildKeys ?? []).map(key => `${panelPrefix}:${key}`).join(' ') : undefined}
          deferMessageActions={node.kind === 'assistantMessage' && (running || pending) && footerTurns.has(`${node.sessionId}:${node.turnId}`)}
          scrollAnchor={activeAnchorKey !== undefined && node === latestTurnNode}
          scrollItemId={conversationItemId(node)}
          scrollItemClassName={cn(
            'ai-conversation-row-slot flex flex-col gap-4',
            processMember && 'ai-conversation-process-item',
            node.kind === 'assistantMessage' && 'ai-conversation-assistant-item',
            node.kind === 'assistantMessage' && process
              && (processMember || (!process.hasEndBoundary && hasVisibleTurnProcessChildren(process)))
              && 'ai-conversation-process-prose',
            node.kind === 'turnProcess' && 'ai-conversation-process-control',
            node.kind === 'turnTail' && '-ml-1.5',
            '[content-visibility:visible] [contain-intrinsic-size:none]',
          )}
          onOpenStoredOutput={onOpenStoredOutput}
          onOpenArtifact={onOpenArtifact}
          indicator={index === rows.length - 1 ? indicator : undefined}
        />
      ))}
      {!nodes.length && indicator}
    </MessageScroller>
      </div>
    </AiQuoteNavigationContext.Provider>
    </AiTurnFileBaselinesContext.Provider>
    </AiSlowResponseContext.Provider>
  );
});
