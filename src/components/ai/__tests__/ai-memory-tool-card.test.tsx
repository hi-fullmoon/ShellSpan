import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProposeMemoryInlineCard,
  RecallHostHistorySurface,
  RecordHostFactsSurface,
  extractProposeMemoryPayload,
  extractRecallHostHistoryPayload,
  extractRecordHostFactsPayload,
} from '@/components/ai/workspace/ai-memory-tool-card';
import * as appActionRegistry from '@/lib/app-actions/registry';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';

const tauriMocks = vi.hoisted(() => ({
  decideProposal: vi.fn(),
  deleteMemory: vi.fn(),
  updateMemory: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', async (original) => ({
  ...(await original<typeof import('@/lib/ipc/tauri')>()),
  invokeDecideAgentMemoryProposal: tauriMocks.decideProposal,
  invokeDeleteAgentMemory: tauriMocks.deleteMemory,
  invokeUpdateAgentMemory: tauriMocks.updateMemory,
}));

function makeToolNode(name: string, output: Record<string, unknown>): AiConversationNodeOf<'tool'> {
  return {
    kind: 'tool',
    key: `tool:${name}`,
    sourceKind: 'agent',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    stepId: 'step-1',
    firstSeq: 1,
    lastSeq: 2,
    timestamp: '2026-12-25T00:00:00.000Z',
    callId: `call-${name}`,
    name,
    nativeName: null,
    title: null,
    summary: '',
    state: 'succeeded',
    effect: 'none',
    durationMs: 12,
    evidenceRefs: [],
    detailRef: { kind: 'agentTool', sessionId: 'sess-1', callId: `call-${name}` },
    input: {},
    output,
    error: null,
    target: null,
    idempotency: 'yes',
    approval: null,
  };
}

describe('AI memory tool cards', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
  });

  afterEach(cleanup);

  it('switches proposal scope and saves non-blocking memory proposal', async () => {
    tauriMocks.decideProposal.mockResolvedValueOnce({ status: 'saved', entry: null });
    const node = makeToolNode('propose_memory', {
      memoryAction: 'proposeMemory',
      proposalId: 'm_1234567890',
      mode: 'create',
      scope: 'profile',
      profileId: 'prof-prod',
      kind: 'rule',
      content: 'Always run nginx -t before reload.',
      reason: 'User asked to validate configs first.',
      status: 'proposed',
    });
    const payload = extractProposeMemoryPayload(node);
    expect(payload).not.toBeNull();

    render(<ProposeMemoryInlineCard payload={payload!} />);
    expect(screen.getByText('Always run nginx -t before reload.')).toBeInTheDocument();
    expect(screen.getByText('This host')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save globally instead' }));
    expect(screen.getByText('Global preference')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(tauriMocks.decideProposal).toHaveBeenCalledWith({
        id: 'm_1234567890',
        action: 'save',
        scope: 'user',
        profileId: undefined,
      });
      expect(screen.getByText('Saved')).toBeInTheDocument();
    });
  });

  it('supports pinning and undoing recorded host facts', async () => {
    tauriMocks.updateMemory.mockResolvedValue({ id: 'm_fact1' });
    tauriMocks.deleteMemory.mockResolvedValue(true);

    const node = makeToolNode('record_host_facts', {
      memoryAction: 'recordHostFacts',
      profileId: 'prof-prod',
      applied: [
        {
          id: 'm_fact1',
          action: 'inserted',
          factKey: 'os',
          content: 'Ubuntu 22.04 LTS',
        },
        {
          id: 'm_fact2',
          action: 'updated',
          factKey: 'config_path:nginx',
          content: '/etc/openresty/nginx.conf',
          previousContent: '/etc/nginx/nginx.conf',
        },
      ],
      skipped: [],
    });
    const payload = extractRecordHostFactsPayload(node);
    expect(payload).not.toBeNull();

    render(<RecordHostFactsSurface payload={payload!} />);
    const user = userEvent.setup();

    const pinButtons = screen.getAllByRole('button', { name: 'Pin' });
    await user.click(pinButtons[0]);
    await waitFor(() => {
      expect(tauriMocks.updateMemory).toHaveBeenCalledWith({ id: 'm_fact1', pinned: true });
      expect(screen.getByText('Pinned')).toBeInTheDocument();
    });

    const undoButtons = screen.getAllByRole('button', { name: 'Undo' });
    await user.click(undoButtons[1]);
    await waitFor(() => {
      expect(tauriMocks.updateMemory).toHaveBeenCalledWith({
        id: 'm_fact2',
        content: '/etc/nginx/nginx.conf',
      });
      expect(screen.getByText('Undone')).toBeInTheDocument();
    });
  });

  it('renders recalled host history digests and opens the original session on click', async () => {
    const dispatchSpy = vi.spyOn(appActionRegistry, 'dispatchAppAction').mockReturnValue({ status: 'applied' });
    const node = makeToolNode('recall_host_history', {
      memoryAction: 'recallHostHistory',
      query: 'nginx 502',
      scope: 'currentHost',
      matches: [
        {
          id: 'sess-old:turn-1',
          sessionId: 'sess-old',
          hostLabel: 'Prod API',
          sessionTitle: 'Nginx 502 Incident',
          userRequest: '{"shellspanDocumentMessage":1,"text":"/system-status ","documents":[],"skills":["system-status"]}',
          outcomeSummary: 'Cleared full /var/log disk and reloaded nginx.',
          commandsSummary: 'df -h ; nginx -t ; systemctl reload nginx',
          updatedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
        },
      ],
    });
    const payload = extractRecallHostHistoryPayload(node);
    expect(payload).not.toBeNull();

    render(<RecallHostHistorySurface payload={payload!} />);
    expect(screen.getByText('Nginx 502 Incident')).toBeInTheDocument();
    expect(screen.getByText('/system-status')).toBeInTheDocument();
    expect(screen.queryByText(/shellspanDocumentMessage/)).toBeNull();
    expect(screen.getByText('Cleared full /var/log disk and reloaded nginx.')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open session' }));
    expect(dispatchSpy).toHaveBeenCalledWith(
      {
        type: 'openAgentSession',
        agentSessionId: 'sess-old',
      },
      { source: 'user' },
    );
    dispatchSpy.mockRestore();
  });
});
