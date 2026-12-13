import type { UserActionResponse } from '@/types/agent-question';
import type { AiConversationNode, AiQuestionNode } from './conversation-node';
import { decodeDocumentMessage } from './document-message';

export interface ConversationExportOptions {
  readonly title: string;
  readonly nodes: readonly AiConversationNode[];
  readonly userLabel: string;
  readonly assistantLabel: string;
  readonly questionLabel?: string;
  readonly answerLabel?: string;
  readonly cancelledLabel?: string;
  readonly actionStatusLabels?: Partial<Record<UserActionResponse, string>>;
}

const DEFAULT_ACTION_STATUS_LABELS: Record<UserActionResponse, string> = {
  completed: 'Completed',
  change_plan: 'Plan updated',
  cancelled: 'Cancelled',
};

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const ATX_HEADING_RE = /^(#{1,6})([ \t]+.*)$/;

/** Shift ATX headings outside fenced code blocks so message headings stay nested under H2 turns. */
export function shiftMarkdownHeadings(markdown: string, minHeadingLevel = 3): string {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let activeFence: { char: string; length: number } | null = null;
  let minFound = Infinity;

  for (const line of lines) {
    const fence = line.match(FENCE_RE);
    if (fence) {
      const marker = fence[1]!;
      const char = marker[0]!;
      if (!activeFence) {
        activeFence = { char, length: marker.length };
      } else if (activeFence.char === char && marker.length >= activeFence.length && line.trim() === marker) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence) continue;
    const heading = line.match(ATX_HEADING_RE);
    if (heading) {
      minFound = Math.min(minFound, heading[1]!.length);
    }
  }

  if (!Number.isFinite(minFound) || minFound >= minHeadingLevel) {
    return normalized;
  }

  const shift = minHeadingLevel - minFound;
  activeFence = null;
  return lines
    .map((line) => {
      const fence = line.match(FENCE_RE);
      if (fence) {
        const marker = fence[1]!;
        const char = marker[0]!;
        if (!activeFence) {
          activeFence = { char, length: marker.length };
        } else if (activeFence.char === char && marker.length >= activeFence.length && line.trim() === marker) {
          activeFence = null;
        }
        return line;
      }
      if (activeFence) return line;
      const heading = line.match(ATX_HEADING_RE);
      if (!heading) return line;
      const level = Math.min(6, heading[1]!.length + shift);
      return `${'#'.repeat(level)}${heading[2]!}`;
    })
    .join('\n');
}

function formatQuestionSection(
  node: AiQuestionNode,
  questionLabel: string,
  answerLabel: string,
  cancelledLabel: string,
  actionStatusLabels: Partial<Record<UserActionResponse, string>>,
): string | null {
  const { question } = node;
  if (question.status === 'pending') return null;

  const lines: string[] = [];
  for (const item of question.questions) {
    const promptText = item.question.trim();
    const header = item.header?.trim();
    const heading = header && promptText
      ? `**${header}**: ${promptText}`
      : header
        ? `**${header}**`
        : `**${promptText}**`;
    if (heading === '****') continue;
    lines.push(`- ${heading}`);

    if (question.status === 'answered') {
      const answer = question.answers.find((entry) => entry.id === item.id);
      const parts: string[] = [];
      if (answer?.selected.length) {
        parts.push(answer.selected.join(', '));
      }
      const custom = answer?.custom?.trim();
      if (custom) {
        parts.push(custom);
      }
      if (parts.length > 0) {
        lines.push(`  - ${answerLabel}: ${parts.join(' — ')}`);
      }
    }
  }

  if (question.actionResponse) {
    const statusLabel = actionStatusLabels[question.actionResponse]
      ?? DEFAULT_ACTION_STATUS_LABELS[question.actionResponse];
    const note = question.actionNote?.trim();
    lines.push(note ? `- ${answerLabel}: ${statusLabel} (${note})` : `- ${answerLabel}: ${statusLabel}`);
  } else if (question.status === 'cancelled') {
    lines.push(`- ${cancelledLabel}`);
  }

  if (lines.length === 0) return null;
  return `## ${questionLabel}\n\n${lines.join('\n')}`;
}

/** Export visible durable human/assistant messages and settled user Q&A as clean Markdown. */
export function formatConversationMarkdown({
  title,
  nodes,
  userLabel,
  assistantLabel,
  questionLabel = 'Question',
  answerLabel = 'Answer',
  cancelledLabel = 'Cancelled',
  actionStatusLabels = DEFAULT_ACTION_STATUS_LABELS,
}: ConversationExportOptions): string {
  const sections: string[] = [];
  const heading = title.trim();
  if (heading) sections.push(`# ${heading}`);

  const visit = (items: readonly AiConversationNode[]): void => {
    for (const node of items) {
      if (node.kind === 'turnProcess') {
        visit(node.children);
        continue;
      }
      if (node.kind === 'userMessage' && node.delivery === 'committed') {
        const message = decodeDocumentMessage(node.content);
        const text = message.text.trim();
        if (text) sections.push(`## ${userLabel}\n\n${shiftMarkdownHeadings(text)}`);
        continue;
      }
      if (node.kind === 'question') {
        const section = formatQuestionSection(node, questionLabel, answerLabel, cancelledLabel, actionStatusLabels);
        if (section) sections.push(section);
        continue;
      }
      if (node.kind === 'assistantMessage') {
        const text = node.blocks
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('')
          .trim();
        if (text) sections.push(`## ${assistantLabel}\n\n${shiftMarkdownHeadings(text)}`);
      }
    }
  };

  visit(nodes);
  return sections.length > (heading ? 1 : 0) ? `${sections.join('\n\n')}\n` : '';
}

export function hasExportableConversationMessages(nodes: readonly AiConversationNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === 'turnProcess') {
      if (hasExportableConversationMessages(node.children)) return true;
      continue;
    }
    if (node.kind === 'userMessage' && node.delivery === 'committed') {
      if (decodeDocumentMessage(node.content).text.trim()) return true;
    }
    if (node.kind === 'question' && node.question.status !== 'pending' && node.question.questions.length > 0) {
      return true;
    }
    if (node.kind === 'assistantMessage') {
      if (node.blocks.some((block) => block.type === 'text' && block.text.trim() !== '')) return true;
    }
  }
  return false;
}

export function exportConversationFileName(title: string): string {
  const sanitized = title
    .replace(/[\u0000-\u001f/\\:*?"<>|]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 120);
  return `${sanitized || 'shellspan-conversation'}.md`;
}
