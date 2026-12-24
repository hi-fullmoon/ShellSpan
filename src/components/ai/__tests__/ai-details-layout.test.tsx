import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AiArtifactDetails } from '@/components/ai/workspace/ai-artifact-details';
import { AiToolExpandedContent } from '@/components/ai/workspace/ai-tool-presentation';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';

const longValue = 'unbroken-payload-'.repeat(100);
const baseNode = {
  sourceKind: 'agent', sessionId: 'details-layout', turnId: 'turn-1', stepId: 'step-1',
  firstSeq: 1, lastSeq: 2, timestamp: '2026-09-04T00:00:00.000Z',
} as const;

beforeEach(async () => {
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
});
afterEach(cleanup);

describe('AI details content sizing', () => {
  it.each([
    ['LF', 'first\nsecond\n', ['first', 'second']],
    ['CRLF', 'first\r\nsecond\r\n', ['first', 'second']],
    ['no final newline', 'first\nsecond', ['first', 'second']],
    ['intentional blank line', 'first\nsecond\n\n', ['first', 'second', '\u00a0']],
  ])('renders %s command output without a synthetic final row', (_case, output, expected) => {
    const node: AiConversationNodeOf<'tool'> = {
      ...baseNode,
      kind: 'tool', key: 'tool:command-output', callId: 'command-output',
      name: 'run_terminal_command', nativeName: null, title: null,
      summary: 'Command exited', state: 'succeeded',
      effect: 'readOnly', durationMs: 1, evidenceRefs: [],
      detailRef: { kind: 'agentTool', sessionId: baseNode.sessionId, callId: 'command-output' },
      input: { command: 'nginx -t' }, output: { stdout: output, exitCode: 0 }, error: null,
      target: null, idempotency: null, approval: null,
    };
    const { container } = render(<AiToolExpandedContent node={node} compact />);
    const lines = [...container.querySelectorAll('.ai-terminal-output .ai-block-line')]
      .map((line) => line.textContent);
    expect(lines).toEqual(expected);
  });

  it('keeps loaded artifact details shrinkable without truncating the preview', async () => {
    const node: AiConversationNodeOf<'artifact'> = {
      ...baseNode,
      kind: 'artifact', key: 'artifact:long-report', artifactId: 'long-report',
      artifactKind: 'text', title: 'Long report', sizeBytes: longValue.length,
      mediaType: 'text/plain', sha256: 'a'.repeat(64), sensitivity: 'internal',
    };
    const { container } = render(
      <AiArtifactDetails
        sessionId={node.sessionId}
        node={node}
        onBack={vi.fn()}
        load={async () => ({
          metadata: {
            artifactId: node.artifactId, kind: 'text', title: node.title,
            mediaType: 'text/plain', sha256: 'a'.repeat(64), sizeBytes: longValue.length,
            sensitivity: 'internal', createdAtUnixMs: 1,
          },
          bodyBase64: btoa(longValue), truncated: false,
        })}
      />,
    );

    expect(await screen.findByText(longValue)).toBeInTheDocument();
    expect(screen.getByText('Text')).toBeInTheDocument();
    expect(screen.getByText('Internal')).toBeInTheDocument();
    const content = container.querySelector<HTMLElement>('[data-slot="scroll-area-content"]');
    expect(content).toHaveStyle({ minWidth: '0' });
    expect(content?.style.minWidth).not.toBe('fit-content');
  });

  it('localizes artifact kind and redacted sensitivity labels instead of showing raw enum values', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    const node: AiConversationNodeOf<'artifact'> = {
      ...baseNode,
      kind: 'artifact', key: 'artifact:redacted', artifactId: 'redacted',
      artifactKind: 'terminal-output', title: 'Redacted output', sizeBytes: 12,
      mediaType: 'text/plain', sha256: 'b'.repeat(64), sensitivity: 'sensitiveRedacted',
    };
    const { container } = render(
      <AiArtifactDetails
        sessionId={node.sessionId}
        node={node}
        onBack={vi.fn()}
        load={async () => ({
          metadata: {
            artifactId: node.artifactId, kind: 'terminal-output', title: node.title,
            mediaType: 'text/plain', sha256: 'b'.repeat(64), sizeBytes: 12,
            sensitivity: 'sensitiveRedacted', createdAtUnixMs: 1,
          },
          bodyBase64: btoa('hello world!'), truncated: false,
        })}
      />,
    );

    expect(await screen.findByText('终端输出')).toBeInTheDocument();
    expect(screen.getByText('已脱敏')).toBeInTheDocument();
    expect(container.textContent).not.toContain('sensitiveRedacted');
    expect(container.textContent).not.toContain('terminal-output');
  });
});
