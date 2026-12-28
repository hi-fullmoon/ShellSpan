import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import zhCN from '@/locales/zh-CN';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ConnectionHostMemoryDialog } from '../connection-host-memory-dialog';
import type { AgentMemoryEntry, AgentSessionDigest } from '@/types/agent-memory';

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
  invokeListProfileSessionDigests: vi.fn(),
  invokeCreateAgentMemory: vi.fn(),
  invokeUpdateAgentMemory: vi.fn(),
  invokeDecideAgentMemoryProposal: vi.fn(),
  invokeDeleteAgentMemory: vi.fn(),
  invokeDeleteAgentSessionDigest: vi.fn(),
  invokeClearAgentMemories: vi.fn(),
  invokeProfileMemorySummary: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokeListAgentMemories: ipcMocks.invokeListAgentMemories,
  invokeListProfileSessionDigests: ipcMocks.invokeListProfileSessionDigests,
  invokeCreateAgentMemory: ipcMocks.invokeCreateAgentMemory,
  invokeUpdateAgentMemory: ipcMocks.invokeUpdateAgentMemory,
  invokeDecideAgentMemoryProposal: ipcMocks.invokeDecideAgentMemoryProposal,
  invokeDeleteAgentMemory: ipcMocks.invokeDeleteAgentMemory,
  invokeDeleteAgentSessionDigest: ipcMocks.invokeDeleteAgentSessionDigest,
  invokeClearAgentMemories: ipcMocks.invokeClearAgentMemories,
  invokeProfileMemorySummary: ipcMocks.invokeProfileMemorySummary,
}));

vi.mock('@/hooks/useToast', () => ({
  useToast: () => toastMocks,
}));

function makeEntry(overrides: Partial<AgentMemoryEntry> = {}): AgentMemoryEntry {
  const now = Date.now();
  return {
    id: 'm_rule_1',
    scope: 'profile',
    profileId: 'prof-1',
    kind: 'rule',
    factKey: null,
    content: 'Use nginx -t before reload',
    reason: null,
    source: 'manual',
    pinned: true,
    status: 'active',
    hitCount: 0,
    createdAt: now - 3600 * 1000,
    updatedAt: now - 3600 * 1000,
    verifiedAt: now - 3600 * 1000,
    ...overrides,
  };
}

function makeDigest(overrides: Partial<AgentSessionDigest> = {}): AgentSessionDigest {
  const now = Date.now();
  return {
    id: 'd_1',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    profileId: 'prof-1',
    targetKind: 'remote',
    hostLabel: 'root@175.178.66.45:22',
    sessionTitle: 'Check System Status',
    userRequest: '{"shellspanDocumentMessage":1,"text":"/system-status ","documents":[],"skills":["system-status"]}',
    outcomeSummary: 'System status check completed on root@175.178.66.45:22 (VM-0-3-tencentos).',
    commandsSummary: "inspect_host ; uptime; echo '---'; free -h ; df -h -x tmpfs -x devtmpfs; ps -eo pid,pcpu,pmem,rss,comm --sort=-pcpu | head -n 20",
    createdAt: now - 86400 * 1000,
    updatedAt: now - 86400 * 1000,
    ...overrides,
  };
}

describe('ConnectionHostMemoryDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipcMocks.invokeListAgentMemories.mockResolvedValue([
      makeEntry(),
      makeEntry({
        id: 'm_fact_1',
        kind: 'fact',
        factKey: 'app_path:prism',
        content: '/apps/prism — 纯静态单文件站点 index.html，由 nginx 暴露',
        source: 'auto',
        pinned: false,
      }),
    ]);
    ipcMocks.invokeListProfileSessionDigests.mockResolvedValue([makeDigest()]);
  });

  it('uses a fixed viewport-bounded height and disables fit-content min-width on ScrollAreaContent across tab switches', async () => {
    render(
      <TooltipProvider>
        <ConnectionHostMemoryDialog
          profileId="prof-1"
          triggerLabel="管理主机记忆"
          triggerAriaLabel="管理主机记忆"
        />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '管理主机记忆' }));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveClass('h-[min(560px,calc(100vh-5rem))]');

    const body = dialog.querySelector('[data-slot="compact-dialog-body"]') as HTMLElement;
    expect(body).toHaveClass('overflow-hidden', 'px-0');

    const scrollContent = dialog.querySelector('[data-slot="scroll-area-content"]') as HTMLElement;
    expect(scrollContent).not.toBeNull();
    expect(scrollContent.style.minWidth).toBe('0px');
    expect(scrollContent).toHaveClass('w-full', 'min-w-0', 'min-h-full');

    await waitFor(() => {
      expect(screen.getByText('Use nginx -t before reload')).toBeVisible();
    });
    const factCard = dialog.querySelector('[data-slot="host-memory-fact-card"]') as HTMLElement;
    expect(factCard).not.toBeNull();
    expect(factCard).toHaveClass('flex-col');
    expect(screen.getByText('app_path:prism')).not.toHaveAttribute('data-slot', 'badge');
    expect(screen.getByText('/apps/prism — 纯静态单文件站点 index.html，由 nginx 暴露').parentElement).toBe(factCard);

    fireEvent.click(screen.getByRole('button', { name: '排障账本' }));

    const commandCode = await screen.findByText(/inspect_host ; uptime/);
    expect(commandCode).toHaveClass('block', 'min-w-0', 'max-w-full', 'truncate');
    expect(screen.getByText('/system-status')).toBeVisible();
    expect(screen.queryByText(/shellspanDocumentMessage/)).toBeNull();
    const digestCard = dialog.querySelector('[data-slot="host-memory-digest-card"]') as HTMLElement;
    expect(digestCard).not.toBeNull();
    expect(digestCard).toHaveClass('flex-col');
    expect(commandCode.parentElement).toBe(digestCard);
    expect(dialog).toHaveClass('h-[min(560px,calc(100vh-5rem))]');
    expect(scrollContent.style.minWidth).toBe('0px');
  });
});
