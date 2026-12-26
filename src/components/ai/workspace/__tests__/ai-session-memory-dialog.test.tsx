import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import zhCN from '@/locales/zh-CN';
import { AiSessionMemoryDialog } from '../ai-session-memory-dialog';
import { AGENT_MEMORY_UPDATED_EVENT } from '../ai-memory-tool-card';
import type { AgentMemoryEntry } from '@/types/agent-memory';

const zhMessages: Record<string, string> = zhCN;

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => {
      const template = zhMessages[key] ?? key;
      if (!params) return template;
      return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`));
    },
  }),
}));

const ipcMocks = vi.hoisted(() => ({
  invokeListAgentMemories: vi.fn(),
  invokeCreateAgentMemory: vi.fn(),
  invokeUpdateAgentMemory: vi.fn(),
  invokeDecideAgentMemoryProposal: vi.fn(),
  invokeDeleteAgentMemory: vi.fn(),
  invokeClearAgentMemories: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokeListAgentMemories: ipcMocks.invokeListAgentMemories,
  invokeCreateAgentMemory: ipcMocks.invokeCreateAgentMemory,
  invokeUpdateAgentMemory: ipcMocks.invokeUpdateAgentMemory,
  invokeDecideAgentMemoryProposal: ipcMocks.invokeDecideAgentMemoryProposal,
  invokeDeleteAgentMemory: ipcMocks.invokeDeleteAgentMemory,
  invokeClearAgentMemories: ipcMocks.invokeClearAgentMemories,
}));

vi.mock('@/hooks/useToast', () => ({
  useToast: () => toastMocks,
}));

function makeEntry(overrides: Partial<AgentMemoryEntry>): AgentMemoryEntry {
  const now = Date.now();
  return {
    id: 'm_default',
    scope: 'profile',
    profileId: 'prof-1',
    kind: 'fact',
    factKey: 'os',
    content: 'TencentOS Server 4.4',
    reason: null,
    source: 'auto',
    pinned: false,
    status: 'active',
    hitCount: 0,
    createdAt: now - 3600 * 1000,
    updatedAt: now - 3600 * 1000,
    verifiedAt: now - 3600 * 1000,
    ...overrides,
  };
}

describe('AiSessionMemoryDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipcMocks.invokeListAgentMemories.mockImplementation(async (input: { scope?: string }) => {
      if (input.scope === 'profile') {
        return [
          makeEntry({
            id: 'm_prop',
            kind: 'rule',
            factKey: null,
            content: 'Use pm2 reload for-you instead of kill',
            reason: 'User asked for zero-downtime restarts',
            source: 'proposed',
            status: 'proposed',
          }),
          makeEntry({
            id: 'm_stale',
            kind: 'rule',
            factKey: null,
            content: 'Legacy deploy path /srv/old',
            source: 'manual',
            pinned: true,
            status: 'stale',
          }),
          makeEntry({
            id: 'm_rule',
            kind: 'rule',
            factKey: null,
            content: 'Run nginx -t before reload',
            source: 'manual',
            pinned: true,
            status: 'active',
          }),
          makeEntry({
            id: 'm_fact',
            kind: 'fact',
            factKey: 'app_path',
            content: '/apps/for-you (Next.js 16.3.1 via pm2-root)',
            source: 'auto',
            pinned: false,
            status: 'active',
          }),
        ];
      }
      return [
        makeEntry({
          id: 'm_user_1',
          scope: 'user',
          profileId: null,
          kind: 'preference',
          factKey: null,
          content: 'Always summarize findings in a concise table',
          source: 'manual',
          pinned: true,
          status: 'active',
        }),
      ];
    });
    ipcMocks.invokeCreateAgentMemory.mockResolvedValue(makeEntry({ id: 'm_new' }));
    ipcMocks.invokeUpdateAgentMemory.mockResolvedValue(makeEntry({ id: 'm_fact', pinned: true }));
    ipcMocks.invokeDecideAgentMemoryProposal.mockResolvedValue({ status: 'saved' });
    ipcMocks.invokeDeleteAgentMemory.mockResolvedValue(true);
    ipcMocks.invokeClearAgentMemories.mockResolvedValue(1);
  });

  it('loads host and personal memories, renders host sections, and switches tabs', async () => {
    render(
      <AiSessionMemoryDialog
        open
        onOpenChange={vi.fn()}
        profileId="prof-1"
        hostLabel="root@175.178.66.45:22"
        initialTab="host"
      />,
    );

    expect(await screen.findByText('/apps/for-you (Next.js 16.3.1 via pm2-root)')).toBeInTheDocument();
    expect(screen.getByText('Run nginx -t before reload')).toBeInTheDocument();
    expect(screen.getByText('Use pm2 reload for-you instead of kill')).toBeInTheDocument();
    expect(screen.getByText('Legacy deploy path /srv/old')).toBeInTheDocument();
    expect(screen.getByText('root@175.178.66.45:22')).toBeInTheDocument();
    expect(screen.getByText(/tok · .* \/ 3 KiB/)).toBeInTheDocument();

    const userTab = screen.getByRole('button', { name: /个人偏好（1）|Personal \(1\)/ });
    fireEvent.click(userTab);

    expect(await screen.findByText('Always summarize findings in a concise table')).toBeInTheDocument();
    expect(screen.getByText(/tok · .* \/ 2 KiB/)).toBeInTheDocument();
  });

  it('hides host tab when profileId is null and shows personal preferences directly', async () => {
    render(
      <AiSessionMemoryDialog
        open
        onOpenChange={vi.fn()}
        profileId={null}
      />,
    );

    expect(await screen.findByText('Always summarize findings in a concise table')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /当前主机|Current host/ })).not.toBeInTheDocument();
    expect(ipcMocks.invokeListAgentMemories).toHaveBeenCalledTimes(1);
    expect(ipcMocks.invokeListAgentMemories).toHaveBeenCalledWith({ scope: 'user' });
  });

  it('supports adding rules, pinning facts, deciding proposals, deleting, and clearing with update notifications', async () => {
    const updateListener = vi.fn();
    window.addEventListener(AGENT_MEMORY_UPDATED_EVENT, updateListener);

    try {
      render(
        <AiSessionMemoryDialog
          open
          onOpenChange={vi.fn()}
          profileId="prof-1"
          hostLabel="root@175.178.66.45:22"
          initialTab="host"
        />,
      );

      await screen.findByText('/apps/for-you (Next.js 16.3.1 via pm2-root)');

      // Add a new host rule
      const input = screen.getByRole('textbox');
      fireEvent.change(input, { target: { value: 'Check disk usage before deploy' } });
      fireEvent.submit(input.closest('form')!);

      await waitFor(() => {
        expect(ipcMocks.invokeCreateAgentMemory).toHaveBeenCalledWith({
          scope: 'profile',
          profileId: 'prof-1',
          kind: 'rule',
          content: 'Check disk usage before deploy',
          pinned: true,
        });
      });

      // Pin observed fact
      const pinButton = screen.getByRole('button', { name: '固定' });
      fireEvent.click(pinButton);
      await waitFor(() => {
        expect(ipcMocks.invokeUpdateAgentMemory).toHaveBeenCalledWith({
          id: 'm_fact',
          pinned: true,
        });
      });

      // Restore stale rule
      const restoreButton = screen.getByRole('button', { name: '恢复生效' });
      fireEvent.click(restoreButton);
      await waitFor(() => {
        expect(ipcMocks.invokeUpdateAgentMemory).toHaveBeenCalledWith({
          id: 'm_stale',
          status: 'active',
        });
      });

      // Approve pending proposal
      const saveButton = screen.getByRole('button', { name: '保存' });
      fireEvent.click(saveButton);
      await waitFor(() => {
        expect(ipcMocks.invokeDecideAgentMemoryProposal).toHaveBeenCalledWith({
          id: 'm_prop',
          action: 'save',
        });
      });

      // Delete first active item
      const deleteButtons = screen.getAllByRole('button', { name: '删除' });
      fireEvent.click(deleteButtons[0]);
      await waitFor(() => {
        expect(ipcMocks.invokeDeleteAgentMemory).toHaveBeenCalled();
      });

      // Clear host memory via confirmation dialog
      const clearTrigger = screen.getByRole('button', { name: '清空主机记忆' });
      fireEvent.click(clearTrigger);

      const confirmButtons = await screen.findAllByRole('button', { name: '清空主机记忆' });
      fireEvent.click(confirmButtons[confirmButtons.length - 1]);

      await waitFor(() => {
        expect(ipcMocks.invokeClearAgentMemories).toHaveBeenCalledWith({
          scope: 'profile',
          profileId: 'prof-1',
        });
      });

      expect(updateListener.mock.calls.length).toBeGreaterThanOrEqual(6);
    } finally {
      window.removeEventListener(AGENT_MEMORY_UPDATED_EVENT, updateListener);
    }
  });

  it('uses scroll-safe dialog structure and selectable content without footer border divider', async () => {
    render(
      <AiSessionMemoryDialog
        open
        onOpenChange={vi.fn()}
        profileId="prof-1"
      />,
    );

    await screen.findByText('/apps/for-you (Next.js 16.3.1 via pm2-root)');

    const dialog = document.querySelector('[data-slot="dialog-content"]');
    expect(dialog).toHaveClass('h-[min(560px,calc(100vh-5rem))]', 'flex-col');

    const body = document.querySelector('[data-slot="compact-dialog-body"]');
    expect(body).toHaveClass('min-h-0', 'flex-1', 'overflow-hidden', 'px-0');

    const scrollArea = document.querySelector('[data-slot="scroll-area"]');
    expect(scrollArea).toHaveClass('min-h-0', 'flex-1');

    const footer = document.querySelector('[data-slot="dialog-footer"]');
    expect(footer).toHaveClass('shrink-0');
    expect(footer?.className).not.toContain('border-t');

    const scrollContent = document.querySelector('[data-slot="scroll-area-content"]');
    expect(scrollContent).toHaveClass('select-text', 'px-4');
  });

  it('respects initialTab="user" when host has no active entries and shows toast on load error', async () => {
    const { rerender } = render(
      <AiSessionMemoryDialog
        open
        onOpenChange={vi.fn()}
        profileId="prof-1"
        hostLabel="root@175.178.66.45:22"
        initialTab="user"
      />,
    );

    expect(await screen.findByText('Always summarize findings in a concise table')).toBeInTheDocument();

    ipcMocks.invokeListAgentMemories.mockRejectedValueOnce(new Error('db unavailable'));
    rerender(
      <AiSessionMemoryDialog
        open={false}
        onOpenChange={vi.fn()}
        profileId="prof-1"
        hostLabel="root@175.178.66.45:22"
        initialTab="host"
      />,
    );
    rerender(
      <AiSessionMemoryDialog
        open
        onOpenChange={vi.fn()}
        profileId="prof-1"
        hostLabel="root@175.178.66.45:22"
        initialTab="host"
      />,
    );

    await waitFor(() => {
      expect(toastMocks.error).toHaveBeenCalledWith('db unavailable');
    });
  });
});
