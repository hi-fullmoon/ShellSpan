import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import type { AgentSessionRewindPreview } from '@/types/agent-session';
import { AiSessionRewindDialog } from '../workspace/ai-session-rewind-dialog';
import { AiConversation } from '../workspace/ai-conversation';
import { AiMessageRewindContext } from '../workspace/ai-conversation-node-seat';
import type { AiUserMessageNode } from '@/lib/ai/conversation-node';

afterEach(cleanup);

const basePreview: AgentSessionRewindPreview = {
  targetMessageId: 'msg-2',
  targetMessageSeq: 12,
  keepThroughSeq: 9,
  targetTurnId: 'turn-2',
  removedTurnCount: 2,
  removedUserMessageCount: 2,
  crossesCompaction: false,
  restorableDraft: { content: 'restart nginx' },
  unrevertedSideEffects: [],
  activeSubagentCount: 0,
  fileChanges: [],
};

it.each(['zh-CN', 'en-US'] as const)('renders rewind dialog with side-effect alert, no footer divider, and triggers confirm in %s', async (locale) => {
  useAppStore.setState({ locale });
  await initI18n(locale);
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  const preview: AgentSessionRewindPreview = {
    ...basePreview,
    crossesCompaction: true,
    unrevertedSideEffects: [
      {
        callId: 'call-1',
        toolName: 'execute_command',
        summary: 'systemctl restart nginx',
        effect: 'stateChange',
        targetLabel: 'prod-web-1',
      },
    ],
  };

  render(
    <AiSessionRewindDialog
      open
      loading={false}
      submitting={false}
      error={null}
      preview={preview}
      hasCurrentDraft
      onCancel={onCancel}
      onConfirm={onConfirm}
    />,
  );

  const dialog = screen.getByTestId('ai-session-rewind-dialog');
  expect(dialog).toHaveTextContent(locale === 'zh-CN' ? '撤回对话' : 'Rewind conversation');
  expect(dialog).toHaveTextContent(locale === 'zh-CN' ? '上下文压缩点' : 'compaction boundary');
  expect(dialog).toHaveTextContent(locale === 'zh-CN' ? '尚未发送的草稿' : 'unsent draft');
  const sideEffectsAlert = screen.getByTestId('ai-rewind-side-effects-alert');
  expect(sideEffectsAlert).toBeInTheDocument();
  expect(sideEffectsAlert).toHaveAttribute('data-variant', 'destructiveSubtle');
  expect(sideEffectsAlert).toHaveAttribute('data-surface', 'soft');
  expect(sideEffectsAlert).toHaveAttribute('data-size', 'sm');
  expect(sideEffectsAlert).toHaveClass('rounded-lg', 'border-0', 'bg-muted/70', '*:[svg]:text-destructive');
  expect(sideEffectsAlert).not.toHaveClass('border-t');
  expect(sideEffectsAlert.querySelector(':scope > svg')).toHaveAttribute('aria-hidden', 'true');

  // Footer must not add a top border divider per AGENTS.md, and ScrollArea must participate in flex height contraction.
  const footer = dialog.querySelector('[data-slot="dialog-footer"]');
  expect(footer?.className).not.toContain('border-t');
  const scrollArea = dialog.querySelector('[data-slot="scroll-area"]');
  expect(scrollArea?.className).toContain('flex-1');
  expect(scrollArea?.className).toContain('min-h-0');
  expect(scrollArea?.parentElement?.className).toContain('flex-col');
  expect(scrollArea?.parentElement?.className).toContain('min-h-0');

  // Expand side-effect details: collapsible spans full alert width instead of indenting under icon column.
  const collapsible = sideEffectsAlert.querySelector('[data-slot="collapsible"]');
  expect(collapsible).toHaveClass('col-span-full');
  expect(sideEffectsAlert.querySelector('[data-slot="alert-description"] [data-slot="collapsible"]')).toBeNull();
  fireEvent.click(screen.getByText(locale === 'zh-CN' ? '查看操作明细（1）' : 'Show details (1)'));
  expect(dialog).toHaveTextContent('systemctl restart nginx');
  expect(dialog).toHaveTextContent('prod-web-1');
  const detailsList = sideEffectsAlert.querySelector('[data-slot="collapsible-content"] ul');
  expect(detailsList).toHaveClass('bg-card', 'divide-y', 'select-text');
  expect(detailsList?.parentElement).toHaveClass('pt-2');
  expect(detailsList?.parentElement).not.toHaveClass('mt-2');

  const confirmBtn = screen.getByRole('button', { name: locale === 'zh-CN' ? '撤回对话' : 'Rewind conversation' });
  expect(confirmBtn).toHaveClass('h-8');
  expect(confirmBtn.querySelector('svg')).toBeNull();
  fireEvent.click(confirmBtn);
  expect(onConfirm).toHaveBeenCalledWith(false);
});

it('shows rewind button on committed user messages, hides on steer messages, and disables when running', async () => {
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
  const onRequestRewind = vi.fn();
  const committed: AiUserMessageNode = {
    kind: 'userMessage',
    key: 'user:m1',
    sourceKind: 'agent',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    stepId: 'step-1',
    firstSeq: 1,
    lastSeq: 1,
    timestamp: '2026-12-19T10:00:00.000Z',
    messageId: 'm1',
    content: 'hello',
    delivery: 'committed',
  };
  const steer: AiUserMessageNode = {
    ...committed,
    key: 'user:m2',
    messageId: 'm2',
    inputKind: 'steer',
  };

  const { container, rerender } = render(
    <AiMessageRewindContext.Provider value={{ enabled: true, onRequestRewind }}>
      <AiConversation nodes={[committed, steer]} status="idle" throughSeq={2} />
    </AiMessageRewindContext.Provider>,
  );

  const buttons = container.querySelectorAll('[data-ai-message-rewind]');
  expect(buttons).toHaveLength(1);
  expect(buttons[0]).not.toHaveAttribute('title');
  expect(buttons[0]).toHaveAttribute('aria-label', 'Revert to before this message');
  fireEvent.click(buttons[0]);
  expect(onRequestRewind).toHaveBeenCalledWith(committed);

  rerender(
    <AiMessageRewindContext.Provider value={{ enabled: false, disabledReason: 'Stop first', onRequestRewind }}>
      <AiConversation nodes={[committed]} status="running" throughSeq={2} />
    </AiMessageRewindContext.Provider>,
  );
  const disabledBtn = container.querySelector('[data-ai-message-rewind]');
  expect(disabledBtn).toBeDisabled();
  expect(disabledBtn).toHaveAttribute('aria-label', 'Stop first');
});

it('renders file rollback changes with badges, conflict hint, and dual confirm buttons', async () => {
  useAppStore.setState({ locale: 'zh-CN' });
  await initI18n('zh-CN');
  const onConfirm = vi.fn();
  const preview: AgentSessionRewindPreview = {
    ...basePreview,
    fileChanges: [
      {
        checkpointId: 'cp-1',
        targetKind: 'local',
        targetId: 'local-1',
        targetPath: '\\\\?\\C:\\Users\\zhengbiwen\\cool-page\\app.ts',
        originalExists: true,
        hasConflict: false,
        editCount: 2,
      },
      {
        checkpointId: 'cp-2',
        targetKind: 'remote',
        targetId: 'remote-1',
        targetPath: '/etc/nginx/site.conf',
        originalExists: false,
        hasConflict: true,
        editCount: 1,
      },
    ],
  };

  render(
    <AiSessionRewindDialog
      open
      loading={false}
      submitting={false}
      error={null}
      preview={preview}
      hasCurrentDraft={false}
      onCancel={vi.fn()}
      onConfirm={onConfirm}
    />,
  );

  const fileSection = screen.getByTestId('ai-rewind-file-changes');
  expect(fileSection).toHaveTextContent('可联动回滚 2 个文件');
  expect(fileSection).toHaveTextContent('C:/Users/zhengbiwen/cool-page/app.ts');
  expect(fileSection.textContent).not.toContain('\\\\?\\');
  expect(fileSection).toHaveTextContent('本地');
  expect(fileSection).toHaveTextContent('修改 2 次');
  expect(fileSection).toHaveTextContent('/etc/nginx/site.conf');
  expect(fileSection).toHaveTextContent('远端');
  expect(fileSection).toHaveTextContent('新建');
  expect(fileSection).toHaveTextContent('冲突');
  expect(fileSection).toHaveTextContent('标有“冲突”的文件已被外部修改');

  fireEvent.click(screen.getByRole('button', { name: '仅撤回对话' }));
  expect(onConfirm).toHaveBeenCalledWith(false);
  fireEvent.click(screen.getByRole('button', { name: '撤回对话并回滚文件' }));
  expect(onConfirm).toHaveBeenCalledWith(true);
});
