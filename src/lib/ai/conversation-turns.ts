import type { AiConversationNode, AiConversationNodeOf } from './conversation-node';
import { documentMessageSummary } from './document-message';

export type AiConversationTurnStatus =
  | 'completed'
  | 'streaming'
  | 'failed'
  | 'cancelled'
  | 'pending';

export interface AiConversationTurnSummary {
  /** Zero-based turn index among loaded turns. */
  readonly index: number;
  /** Durable key of the turn's opening user message node. */
  readonly nodeKey: string;
  /** Stable DOM `data-message-id` of the turn's opening user message row. */
  readonly itemId: string;
  /** Index of the opening user message inside `allNodes`. */
  readonly nodeIndex: number;
  readonly turnId: string | null;
  /** Single-line cleaned user prompt text (empty when image-only). */
  readonly promptText: string;
  /** Number of attached images on the opening user message. */
  readonly imageCount: number;
  /** Cleaned plain-text preview of the assistant response for this turn. */
  readonly replyPreview: string;
  /** Fallback error text when the turn failed without a visible reply. */
  readonly errorText: string | null;
  readonly status: AiConversationTurnStatus;
  readonly timestamp: string;
}

export interface AiConversationTurnProjection {
  readonly turns: readonly AiConversationTurnSummary[];
  /** Maps any node key within a turn (including nested turnProcess children) to its turn index. */
  readonly nodeKeyToTurnIndex: ReadonlyMap<string, number>;
}

export interface ConversationTurnExtractor {
  readonly extract: (nodes: readonly AiConversationNode[]) => AiConversationTurnProjection;
}

const MAX_PROMPT_PREVIEW_CHARS = 200;
const MAX_REPLY_PREVIEW_CHARS = 320;
const MAX_MARKDOWN_SCAN_CHARS = MAX_REPLY_PREVIEW_CHARS * 4;
const NON_WHITESPACE_PATTERN = /\S/;

export function conversationItemId(node: AiConversationNode): string {
  return node.kind === 'userMessage'
    ? `user:${node.clientSubmissionId ?? node.messageId}`
    : node.key;
}

function hasNonWhitespace(text: string): boolean {
  return NON_WHITESPACE_PATTERN.test(text);
}

function clampPreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trimEnd()}…`;
}

function normalizeInlineWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

export function stripMarkdownForPreview(markdown: string): string {
  if (!markdown) return '';
  const windowText = markdown.length > MAX_MARKDOWN_SCAN_CHARS
    ? markdown.slice(0, MAX_MARKDOWN_SCAN_CHARS)
    : markdown;
  const cleaned = windowText
    // Remove fenced code block delimiter lines while keeping inner code readable
    .replace(/^[ \t]*```[^\n]*$/gmu, ' ')
    .replace(/^[ \t]*~~~[^\n]*$/gmu, ' ')
    // Replace markdown images and links with their visible labels
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    // Strip ATX heading markers, blockquotes, and list bullets at line starts
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, '')
    .replace(/^[ \t]*>[ \t]?/gmu, '')
    .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gmu, '')
    // Strip inline code and emphasis markers
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/(\*\*|__|~~)(.*?)\1/gsu, '$2')
    .replace(/(^|[\s(])([*_])([^\s*_](?:.*?[^\s*_])?)\2(?=[\s).,!?:;]|$)/gsu, '$1$3');
  return clampPreview(normalizeInlineWhitespace(cleaned), MAX_REPLY_PREVIEW_CHARS);
}

function hasAssistantText(node: AiConversationNodeOf<'assistantMessage'>): boolean {
  for (const block of node.blocks) {
    if (block.type === 'text' && hasNonWhitespace(block.text)) {
      return true;
    }
  }
  return false;
}

function extractAssistantPreviewSource(
  node: AiConversationNodeOf<'assistantMessage'>,
  maxChars: number,
): string {
  let collected = '';
  for (const block of node.blocks) {
    if (block.type !== 'text') continue;
    const firstNonWs = block.text.search(NON_WHITESPACE_PATTERN);
    if (firstNonWs < 0) continue;
    if (collected.length === 0) {
      const sliceEnd = firstNonWs + maxChars;
      collected = block.text.length > sliceEnd
        ? block.text.slice(firstNonWs, sliceEnd)
        : (firstNonWs > 0 ? block.text.slice(firstNonWs) : block.text);
    } else {
      const remaining = maxChars - collected.length;
      if (remaining <= 0) break;
      if (remaining <= 2) {
        collected += '\n\n'.slice(0, remaining);
        break;
      }
      const nextRemaining = remaining - 2;
      collected += '\n\n';
      collected += block.text.length > nextRemaining
        ? block.text.slice(0, nextRemaining)
        : block.text;
    }
    if (collected.length >= maxChars) break;
  }
  return collected.trimEnd();
}

interface ExtractedTurn {
  readonly summary: AiConversationTurnSummary;
  readonly keys: readonly string[];
}

function extractTurnRange(
  nodes: readonly AiConversationNode[],
  turnIndex: number,
  start: number,
  end: number,
): ExtractedTurn {
  const opening = nodes[start] as AiConversationNodeOf<'userMessage'>;
  const promptSummary = normalizeInlineWhitespace(documentMessageSummary(opening.content));
  const keys: string[] = [opening.key];

  let latestAssistantNode: AiConversationNodeOf<'assistantMessage'> | null = null;
  let latestAssistantTimestamp: string | null = null;
  let latestAssistantState: AiConversationNodeOf<'assistantMessage'>['state'] | null = null;
  let latestProcessNode: AiConversationNodeOf<'assistantMessage'> | null = null;
  let latestProcessTimestamp: string | null = null;
  let turnTailSummary = '';
  let turnTailTimestamp: string | null = null;
  let turnTailStatus: AiConversationNodeOf<'turnTail'>['status'] | null = null;
  let latestErrorText: string | null = null;
  let latestErrorState: AiConversationNodeOf<'error'>['state'] | null = null;
  let hasActiveWork = false;

  for (let index = start + 1; index < end; index += 1) {
    const node = nodes[index];
    keys.push(node.key);

    if (node.kind === 'assistantMessage') {
      if (hasAssistantText(node)) {
        latestAssistantNode = node;
        latestAssistantTimestamp = node.timestamp || latestAssistantTimestamp;
      }
      latestAssistantState = node.state;
      if (node.state === 'streaming') {
        hasActiveWork = true;
      }
    } else if (node.kind === 'turnProcess') {
      if (node.status === 'running' || node.status === 'waiting') {
        hasActiveWork = true;
      }
      for (const child of node.children) {
        keys.push(child.key);
        if (child.kind === 'assistantMessage') {
          if (hasAssistantText(child)) {
            latestProcessNode = child;
            latestProcessTimestamp = child.timestamp || latestProcessTimestamp;
          }
          if (child.state === 'streaming') {
            hasActiveWork = true;
          }
        } else if (child.kind === 'reasoning' && child.state === 'streaming') {
          hasActiveWork = true;
        } else if (child.kind === 'error') {
          if (hasNonWhitespace(child.message)) latestErrorText = child.message;
          latestErrorState = child.state;
        }
      }
    } else if (node.kind === 'turnTail') {
      if (node.summaryText && hasNonWhitespace(node.summaryText)) {
        turnTailSummary = node.summaryText;
      }
      if (node.timestamp) {
        turnTailTimestamp = node.timestamp;
      }
      turnTailStatus = node.status;
      hasActiveWork = false;
    } else if (node.kind === 'reasoning') {
      if (node.state === 'streaming') {
        hasActiveWork = true;
      }
    } else if (node.kind === 'error') {
      if (hasNonWhitespace(node.message)) latestErrorText = node.message;
      latestErrorState = node.state;
    }
  }

  const rawReply = latestAssistantNode
    ? extractAssistantPreviewSource(latestAssistantNode, MAX_MARKDOWN_SCAN_CHARS)
    : turnTailSummary
      || (latestProcessNode
        ? extractAssistantPreviewSource(latestProcessNode, MAX_MARKDOWN_SCAN_CHARS)
        : '');
  const replyPreview = stripMarkdownForPreview(rawReply);

  let status: AiConversationTurnStatus;
  if (
    hasActiveWork
    || opening.delivery === 'pending'
    || opening.delivery === 'confirming'
    || opening.delivery === 'unconfirmed'
  ) {
    status = 'streaming';
  } else if (
    turnTailStatus === 'failed'
    || opening.delivery === 'failed'
    || (latestAssistantState === 'failed' && !replyPreview)
    || (latestErrorState === 'failed' && !replyPreview)
  ) {
    status = 'failed';
  } else if (
    turnTailStatus === 'cancelled'
    || latestAssistantState === 'cancelled'
    || latestAssistantState === 'interrupted'
  ) {
    status = 'cancelled';
  } else if (replyPreview || turnTailStatus === 'completed' || turnTailStatus === 'incomplete') {
    status = 'completed';
  } else {
    status = 'pending';
  }

  const summary: AiConversationTurnSummary = {
    index: turnIndex,
    nodeKey: opening.key,
    itemId: conversationItemId(opening),
    nodeIndex: start,
    turnId: opening.turnId,
    promptText: clampPreview(promptSummary, MAX_PROMPT_PREVIEW_CHARS),
    imageCount: opening.images?.length ?? 0,
    replyPreview,
    errorText: latestErrorText
      ? clampPreview(normalizeInlineWhitespace(latestErrorText), MAX_REPLY_PREVIEW_CHARS)
      : null,
    status,
    timestamp:
      turnTailTimestamp
      || latestAssistantTimestamp
      || latestProcessTimestamp
      || opening.timestamp,
  };

  return { summary, keys };
}

function collectTurnStarts(nodes: readonly AiConversationNode[]): number[] {
  const starts: number[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (node.kind === 'userMessage' && node.inputKind !== 'steer') {
      starts.push(index);
    }
  }
  return starts;
}

function sameNodeSlice(
  previousNodes: readonly AiConversationNode[],
  allNodes: readonly AiConversationNode[],
  start: number,
  end: number,
): boolean {
  const length = end - start;
  if (previousNodes.length !== length) return false;
  for (let index = 0; index < length; index += 1) {
    if (previousNodes[index] !== allNodes[start + index]) return false;
  }
  return true;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function sameTurnSummary(a: AiConversationTurnSummary, b: AiConversationTurnSummary): boolean {
  return (
    a.index === b.index
    && a.nodeKey === b.nodeKey
    && a.itemId === b.itemId
    && a.nodeIndex === b.nodeIndex
    && a.turnId === b.turnId
    && a.promptText === b.promptText
    && a.imageCount === b.imageCount
    && a.replyPreview === b.replyPreview
    && a.errorText === b.errorText
    && a.status === b.status
    && a.timestamp === b.timestamp
  );
}

interface CachedTurnEntry {
  readonly summary: AiConversationTurnSummary;
  readonly nodes: readonly AiConversationNode[];
  readonly keys: readonly string[];
}

export function createConversationTurnExtractor(): ConversationTurnExtractor {
  let previousNodes: readonly AiConversationNode[] | null = null;
  let previousEntries: CachedTurnEntry[] = [];
  let previousProjection: AiConversationTurnProjection | null = null;

  return {
    extract(nodes: readonly AiConversationNode[]): AiConversationTurnProjection {
      if (previousProjection && nodes === previousNodes) {
        return previousProjection;
      }

      const turnStarts = collectTurnStarts(nodes);
      const nextEntries: CachedTurnEntry[] = [];
      let turnsChanged = turnStarts.length !== previousEntries.length;
      let keysChanged = turnStarts.length !== previousEntries.length;

      for (let turnIndex = 0; turnIndex < turnStarts.length; turnIndex += 1) {
        const start = turnStarts[turnIndex];
        const end = turnIndex + 1 < turnStarts.length ? turnStarts[turnIndex + 1] : nodes.length;
        const previousEntry = previousEntries[turnIndex];

        if (
          previousEntry
          && previousEntry.summary.index === turnIndex
          && previousEntry.summary.nodeIndex === start
          && sameNodeSlice(previousEntry.nodes, nodes, start, end)
        ) {
          nextEntries.push(previousEntry);
          continue;
        }

        const extracted = extractTurnRange(nodes, turnIndex, start, end);
        const stableSummary = previousEntry && sameTurnSummary(previousEntry.summary, extracted.summary)
          ? previousEntry.summary
          : extracted.summary;
        if (stableSummary !== previousEntry?.summary) {
          turnsChanged = true;
        }
        const stableKeys = previousEntry && sameStringArray(previousEntry.keys, extracted.keys)
          ? previousEntry.keys
          : extracted.keys;
        if (stableKeys !== previousEntry?.keys) {
          keysChanged = true;
        }
        nextEntries.push({
          summary: stableSummary,
          nodes: nodes.slice(start, end),
          keys: stableKeys,
        });
      }

      previousNodes = nodes;
      previousEntries = nextEntries;

      if (previousProjection && !turnsChanged && !keysChanged) {
        return previousProjection;
      }

      const turns = previousProjection && !turnsChanged
        ? previousProjection.turns
        : nextEntries.map((entry) => entry.summary);

      let nodeKeyToTurnIndex: ReadonlyMap<string, number>;
      if (previousProjection && !keysChanged) {
        nodeKeyToTurnIndex = previousProjection.nodeKeyToTurnIndex;
      } else {
        const map = new Map<string, number>();
        for (const entry of nextEntries) {
          for (const key of entry.keys) {
            map.set(key, entry.summary.index);
          }
        }
        nodeKeyToTurnIndex = map;
      }

      previousProjection = { turns, nodeKeyToTurnIndex };
      return previousProjection;
    },
  };
}

export function extractConversationTurns(
  nodes: readonly AiConversationNode[],
): AiConversationTurnProjection {
  const turnStarts = collectTurnStarts(nodes);
  const turns: AiConversationTurnSummary[] = [];
  const nodeKeyToTurnIndex = new Map<string, number>();

  for (let turnIndex = 0; turnIndex < turnStarts.length; turnIndex += 1) {
    const start = turnStarts[turnIndex];
    const end = turnIndex + 1 < turnStarts.length ? turnStarts[turnIndex + 1] : nodes.length;
    const extracted = extractTurnRange(nodes, turnIndex, start, end);
    turns.push(extracted.summary);
    for (const key of extracted.keys) {
      nodeKeyToTurnIndex.set(key, turnIndex);
    }
  }

  return { turns, nodeKeyToTurnIndex };
}
