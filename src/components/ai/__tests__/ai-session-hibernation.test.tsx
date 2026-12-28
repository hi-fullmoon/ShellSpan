import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiSessionAdapter, AiSessionListener, AiSessionView } from '@/lib/ai/session-adapter';
import { useAiSessionController } from '../workspace/use-ai-session-controller';
import { clearMemoryBreadcrumbs, getMemoryBreadcrumbs } from '@/lib/host/memory-breadcrumbs';

function makeSessionView(sessionId: string, status: AiSessionView['status']): AiSessionView {
  return {
    summary: {
      id: sessionId,
      kind: 'agent',
      title: 'Test Session',
      updatedAt: '2026-12-28T09:00:00.000Z',
      status,
      scopeKey: 'workbench-ai',
      targetId: 'workbench-ai',
      archived: false,
      revision: 1,
    },
    snapshot: {
      kind: 'agent',
      value: {
        header: {
          sessionId,
          createdAtUnixMs: 1_700_000_000_000,
          goal: 'Test Session',
          target: { targetId: 'workbench-ai', kind: 'local', label: 'Local' },
        },
        status,
        ended: false,
        archived: false,
        eventCount: 1,
        surface: { messages: [] },
        task: {},
        recovery: { status: 'none' },
      } as never,
    },
    nodes: [],
    activityNodes: [],
    inbox: [],
    pendingApproval: null,
    status,
    error: null,
    throughSeq: 0,
    revision: 1,
    canLoadOlder: false,
  };
}

function createMockAdapter(view: AiSessionView) {
  const listeners = new Map<string, Set<AiSessionListener>>();
  const unsubscribeSpies: Array<ReturnType<typeof vi.fn>> = [];
  const open = vi.fn(async () => view);
  const trimToBudget = vi.fn(() => 1);
  const list = vi.fn(async () => ({ sessions: [view.summary] }));

  const adapter: AiSessionAdapter<'agent'> = {
    kind: 'agent',
    list,
    create: vi.fn(async () => view),
    open,
    peek: vi.fn(() => undefined),
    subscribe: vi.fn((sessionId: string, listener: AiSessionListener) => {
      const set = listeners.get(sessionId) ?? new Set<AiSessionListener>();
      set.add(listener);
      listeners.set(sessionId, set);
      const unsub = vi.fn(() => {
        set.delete(listener);
      });
      unsubscribeSpies.push(unsub);
      return unsub;
    }),
    submit: vi.fn(async () => ({ sessionId: view.summary.id, clientOperationId: 'op-1', mode: 'start' as const })),
    stop: vi.fn(async () => undefined),
    approve: vi.fn(async () => undefined),
    reject: vi.fn(async () => undefined),
    answerQuestion: vi.fn(async () => undefined),
    archive: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    mutateInbox: vi.fn(async () => undefined),
    rename: vi.fn(async () => undefined),
    refresh: vi.fn(async () => view),
    loadOlder: vi.fn(async () => []),
    loadArtifact: vi.fn(async () => ({}) as never),
    trimToBudget,
    dispose: vi.fn(),
  };

  return { adapter, listeners, unsubscribeSpies, open, trimToBudget };
}

beforeEach(() => {
  clearMemoryBreadcrumbs();
});

describe('useAiSessionController idle hibernation', () => {
  it('hibernates an inactive idle session after grace period and wakes it when active returns', async () => {
    const view = makeSessionView('wb-session-1', 'idle');
    const mock = createMockAdapter(view);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useAiSessionController({
        scope: 'workbench',
        active,
        adapter: mock.adapter,
        idleHibernationMs: 40,
      }),
      { initialProps: { active: true } },
    );

    await waitFor(() => {
      expect(result.current.view?.summary.id).toBe('wb-session-1');
    });
    expect(mock.open).toHaveBeenCalledTimes(1);
    expect(mock.listeners.get('wb-session-1')?.size).toBe(1);

    // Leave view (active -> false): should hibernate after 40ms.
    rerender({ active: false });

    await waitFor(() => {
      expect(result.current.view).toBeNull();
    }, { timeout: 1_500 });

    expect(mock.listeners.get('wb-session-1')?.size).toBe(0);
    expect(mock.trimToBudget).toHaveBeenCalled();
    expect(
      getMemoryBreadcrumbs().some((item) => item.kind === 'agent.session_hibernate'),
    ).toBe(true);

    // Return to view (active -> true): should automatically re-subscribe and re-open.
    rerender({ active: true });

    await waitFor(() => {
      expect(result.current.view?.summary.id).toBe('wb-session-1');
    });
    expect(mock.open).toHaveBeenCalledTimes(2);
    expect(mock.listeners.get('wb-session-1')?.size).toBe(1);
  });

  it('exempts running sessions from hibernation while inactive', async () => {
    const view = makeSessionView('wb-session-running', 'running');
    const mock = createMockAdapter(view);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useAiSessionController({
        scope: 'workbench',
        active,
        adapter: mock.adapter,
        idleHibernationMs: 40,
      }),
      { initialProps: { active: true } },
    );

    await waitFor(() => {
      expect(result.current.view?.summary.id).toBe('wb-session-running');
    });

    rerender({ active: false });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 90));
    });

    expect(result.current.view?.summary.id).toBe('wb-session-running');
    expect(mock.listeners.get('wb-session-running')?.size).toBe(1);
    expect(mock.trimToBudget).not.toHaveBeenCalled();
  });
});
