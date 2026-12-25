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

const MAX_PROMPT_PREVIEW_CHARS = 200;
const MAX_REPLY_PREVIEW_CHARS = 320;
const MAX_MARKDOWN_SCAN_CHARS = MAX_REPLY_PREVIEW_CHARS * 4;

export function conversationItemId(node: AiConversationNode): string {
  return node.kind === 'userMessage'
    ? `user:${node.clientSubmissionId ?? node.messageId}`
    : node.key;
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

function extractAssistantText(node: AiConversationNodeOf<'assistantMessage'>): string {
  const parts: string[] = [];
  for (const block of node.blocks) {
    if (block.type === 'text' && block.text.trim()) {
      parts.push(block.text);
    }
  }
  return parts.join('\n\n').trim();
}

export function extractConversationTurns(
  nodes: readonly AiConversationNode[],
): AiConversationTurnProjection {
  const turns: AiConversationTurnSummary[] = [];
  const nodeKeyToTurnIndex = new Map<string, number>();

  interface TurnAccumulator {
    readonly index: number;
    readonly nodeKey: string;
    readonly itemId: string;
    readonly nodeIndex: number;
    readonly turnId: string | null;
    readonly promptText: string;
    readonly imageCount: number;
    readonly userTimestamp: string;
    readonly userDelivery: AiConversationNodeOf<'userMessage'>['delivery'];
    latestAssistantText: string;
    latestAssistantTimestamp: string | null;
    latestAssistantState: AiConversationNodeOf<'assistantMessage'>['state'] | null;
    latestProcessText: string;
    latestProcessTimestamp: string | null;
    turnTailSummary: string;
    turnTailTimestamp: string | null;
    turnTailStatus: AiConversationNodeOf<'turnTail'>['status'] | null;
    latestErrorText: string | null;
    latestErrorState: AiConversationNodeOf<'error'>['state'] | null;
    hasActiveWork: boolean;
  }

  let current: TurnAccumulator | null = null;

  const finalizeCurrent = (): void => {
    if (!current) return;
    const rawReply = current.latestAssistantText
      || current.turnTailSummary
      || current.latestProcessText;
    const replyPreview = stripMarkdownForPreview(rawReply);

    let status: AiConversationTurnStatus;
    if (
      current.hasActiveWork
      || current.userDelivery === 'pending'
      || current.userDelivery === 'confirming'
      || current.userDelivery === 'unconfirmed'
    ) {
      status = 'streaming';
    } else if (
      current.turnTailStatus === 'failed'
      || current.userDelivery === 'failed'
      || (current.latestAssistantState === 'failed' && !replyPreview)
      || (current.latestErrorState === 'failed' && !replyPreview)
    ) {
      status = 'failed';
    } else if (
      current.turnTailStatus === 'cancelled'
      || current.latestAssistantState === 'cancelled'
      || current.latestAssistantState === 'interrupted'
    ) {
      status = 'cancelled';
    } else if (replyPreview || current.turnTailStatus === 'completed' || current.turnTailStatus === 'incomplete') {
      status = 'completed';
    } else {
      status = 'pending';
    }

    turns.push({
      index: current.index,
      nodeKey: current.nodeKey,
      itemId: current.itemId,
      nodeIndex: current.nodeIndex,
      turnId: current.turnId,
      promptText: current.promptText,
      imageCount: current.imageCount,
      replyPreview,
      errorText: current.latestErrorText
        ? clampPreview(normalizeInlineWhitespace(current.latestErrorText), MAX_REPLY_PREVIEW_CHARS)
        : null,
      status,
      timestamp:
        current.turnTailTimestamp
        || current.latestAssistantTimestamp
        || current.latestProcessTimestamp
        || current.userTimestamp,
    });
  };

  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (node.kind === 'userMessage' && node.inputKind !== 'steer') {
      finalizeCurrent();
      const turnIndex = turns.length;
      const summary = normalizeInlineWhitespace(documentMessageSummary(node.content));
      current = {
        index: turnIndex,
        nodeKey: node.key,
        itemId: conversationItemId(node),
        nodeIndex: index,
        turnId: node.turnId,
        promptText: clampPreview(summary, MAX_PROMPT_PREVIEW_CHARS),
        imageCount: node.images?.length ?? 0,
        userTimestamp: node.timestamp,
        userDelivery: node.delivery,
        latestAssistantText: '',
        latestAssistantTimestamp: null,
        latestAssistantState: null,
        latestProcessText: '',
        latestProcessTimestamp: null,
        turnTailSummary: '',
        turnTailTimestamp: null,
        turnTailStatus: null,
        latestErrorText: null,
        latestErrorState: null,
        hasActiveWork: false,
      };
      nodeKeyToTurnIndex.set(node.key, turnIndex);
      continue;
    }

    if (!current) continue;

    nodeKeyToTurnIndex.set(node.key, current.index);

    if (node.kind === 'assistantMessage') {
      const text = extractAssistantText(node);
      if (text) {
        current.latestAssistantText = text;
        current.latestAssistantTimestamp = node.timestamp || current.latestAssistantTimestamp;
      }
      current.latestAssistantState = node.state;
      if (node.state === 'streaming') {
        current.hasActiveWork = true;
      }
    } else if (node.kind === 'turnProcess') {
      if (node.status === 'running' || node.status === 'waiting') {
        current.hasActiveWork = true;
      }
      for (const child of node.children) {
        nodeKeyToTurnIndex.set(child.key, current.index);
        if (child.kind === 'assistantMessage') {
          const text = extractAssistantText(child);
          if (text) {
            current.latestProcessText = text;
            current.latestProcessTimestamp = child.timestamp || current.latestProcessTimestamp;
          }
          if (child.state === 'streaming') {
            current.hasActiveWork = true;
          }
        } else if (child.kind === 'reasoning' && child.state === 'streaming') {
          current.hasActiveWork = true;
        } else if (child.kind === 'error') {
          if (child.message.trim()) current.latestErrorText = child.message;
          current.latestErrorState = child.state;
        }
      }
    } else if (node.kind === 'turnTail') {
      if (node.summaryText?.trim()) {
        current.turnTailSummary = node.summaryText;
      }
      if (node.timestamp) {
        current.turnTailTimestamp = node.timestamp;
      }
      current.turnTailStatus = node.status;
      current.hasActiveWork = false;
    } else if (node.kind === 'reasoning') {
      if (node.state === 'streaming') {
        current.hasActiveWork = true;
      }
    } else if (node.kind === 'error') {
      if (node.message.trim()) current.latestErrorText = node.message;
      current.latestErrorState = node.state;
    }
  }

  finalizeCurrent();

  return { turns, nodeKeyToTurnIndex };
}
