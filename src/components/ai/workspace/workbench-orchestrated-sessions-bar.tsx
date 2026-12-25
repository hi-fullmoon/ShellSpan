import { useEffect, useMemo, useState } from 'react';
import { LoaderCircleIcon, TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/hooks/useI18n';
import type { AiConversationNode } from '@/lib/ai/conversation-node';
import { dispatchAppAction } from '@/lib/app-actions/registry';
import {
  invokeGetAgentRuntimeSession,
  isTauriRuntime,
  subscribeAgentRuntimeSessionEvents,
} from '@/lib/ipc/tauri';
import type { AiPendingApproval } from '@/lib/ai/session-adapter';
import type { AgentSessionRuntimeStatus } from '@/types/agent-session';
import { WorkbenchInlineApprovalDialog } from './workbench-inline-approval-dialog';

export interface OrchestratedSessionRef {
  readonly sessionId: string;
  readonly title: string;
  readonly initialStatus: AgentSessionRuntimeStatus | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function extractOrchestratedSessions(
  nodes: readonly AiConversationNode[],
): readonly OrchestratedSessionRef[] {
  const byId = new Map<string, OrchestratedSessionRef>();
  const flatNodes: AiConversationNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'turnProcess') {
      flatNodes.push(...node.children);
    } else {
      flatNodes.push(node);
    }
  }
  for (const node of flatNodes) {
    if (node.kind !== 'tool' || node.name !== 'app_session') continue;
    const output = asRecord(node.output);
    if (!output) continue;
    const action = typeof output.sessionAction === 'string' ? output.sessionAction : null;
    if (action === 'create' || action === 'sendPrompt' || action === 'stop') {
      const sessionId = typeof output.sessionId === 'string' ? output.sessionId : null;
      if (!sessionId) continue;
      const title = typeof output.title === 'string' && output.title.trim() ? output.title.trim() : sessionId;
      const initialStatus: AgentSessionRuntimeStatus | null = action === 'stop'
        ? 'idle'
        : output.started === true
          ? 'running'
          : null;
      byId.set(sessionId, { sessionId, title, initialStatus });
    } else if (action === 'status' || action === 'wait') {
      const list = Array.isArray(output.sessions) ? output.sessions : [];
      for (const raw of list) {
        const entry = asRecord(raw);
        const sessionId = typeof entry?.sessionId === 'string' ? entry.sessionId : null;
        if (!sessionId) continue;
        const title = typeof entry?.title === 'string' && entry.title.trim() ? entry.title.trim() : sessionId;
        const rawStatus = typeof entry?.status === 'string' ? entry.status : null;
        const initialStatus = rawStatus === 'running'
          || rawStatus === 'waiting'
          || rawStatus === 'idle'
          || rawStatus === 'completed'
          || rawStatus === 'failed'
          || rawStatus === 'cancelled'
          ? rawStatus
          : null;
        byId.set(sessionId, { sessionId, title, initialStatus });
      }
    }
  }
  return [...byId.values()];
}

export interface WorkbenchOrchestratedSessionsBarProps {
  readonly nodes: readonly AiConversationNode[];
  /** Optional overrides for inline approval tests. */
  readonly loadPendingApproval?: (sessionId: string) => Promise<AiPendingApproval | null>;
  readonly approveTool?: (
    approval: AiPendingApproval,
    options?: { readonly allowForSession?: boolean; readonly allowForHost?: boolean },
  ) => Promise<void>;
  readonly rejectTool?: (approval: AiPendingApproval, reason?: string) => Promise<void>;
}

export function WorkbenchOrchestratedSessionsBar({
  nodes,
  loadPendingApproval,
  approveTool,
  rejectTool,
}: WorkbenchOrchestratedSessionsBarProps): React.ReactNode {
  const { t } = useI18n();
  const tracked = useMemo(() => extractOrchestratedSessions(nodes), [nodes]);
  const [liveStatuses, setLiveStatuses] = useState<Readonly<Record<string, AgentSessionRuntimeStatus>>>({});
  const [inlineApprovalTarget, setInlineApprovalTarget] = useState<OrchestratedSessionRef | null>(null);

  const trackedKey = tracked.map((item) => item.sessionId).join(',');
  useEffect(() => {
    const trackedIds = new Set(tracked.map((item) => item.sessionId));
    setLiveStatuses((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((key) => trackedIds.has(key))) return prev;
      const next: Record<string, AgentSessionRuntimeStatus> = {};
      for (const key of keys) {
        if (trackedIds.has(key)) next[key] = prev[key];
      }
      return next;
    });
    if (!tracked.length || !isTauriRuntime()) return;
    let active = true;
    const unlisteners: (() => void)[] = [];
    const receivedLiveEvent = new Set<string>();

    for (const item of tracked) {
      void subscribeAgentRuntimeSessionEvents(item.sessionId, (event) => {
        if (!active) return;
        if (event.type === 'agent/status' || event.type === 'session/ended') {
          receivedLiveEvent.add(item.sessionId);
          const next = event.data.status;
          setLiveStatuses((prev) => (
            prev[item.sessionId] === next ? prev : { ...prev, [item.sessionId]: next }
          ));
        }
      }).then((dispose) => {
        if (!active) dispose();
        else unlisteners.push(dispose);
      }).catch(() => undefined);

      void invokeGetAgentRuntimeSession({ sessionId: item.sessionId })
        .then((snapshot) => {
          if (!active || receivedLiveEvent.has(item.sessionId)) return;
          setLiveStatuses((prev) => (
            prev[item.sessionId] === snapshot.status
              ? prev
              : { ...prev, [item.sessionId]: snapshot.status }
          ));
        })
        .catch(() => undefined);
    }

    return () => {
      active = false;
      for (const dispose of unlisteners) dispose();
    };
  }, [trackedKey]);

  const resolved = useMemo(() => (
    tracked.map((item) => ({
      ...item,
      status: liveStatuses[item.sessionId] ?? item.initialStatus,
    }))
  ), [liveStatuses, tracked]);

  const waiting = resolved.filter((item) => item.status === 'waiting');
  const running = resolved.filter((item) => item.status === 'running');
  const activeApprovalTarget = inlineApprovalTarget
    && waiting.some((item) => item.sessionId === inlineApprovalTarget.sessionId)
    ? inlineApprovalTarget
    : null;

  useEffect(() => {
    if (inlineApprovalTarget && !activeApprovalTarget) {
      setInlineApprovalTarget(null);
    }
  }, [activeApprovalTarget, inlineApprovalTarget]);

  if (waiting.length === 0 && running.length === 0) return null;

  const openSession = (sessionId: string): void => {
    dispatchAppAction({ type: 'openAgentSession', agentSessionId: sessionId }, { source: 'user' });
  };

  const refreshSessionStatus = (sessionId: string): void => {
    if (!isTauriRuntime()) return;
    void invokeGetAgentRuntimeSession({ sessionId })
      .then((snapshot) => {
        setLiveStatuses((prev) => (
          prev[sessionId] === snapshot.status
            ? prev
            : { ...prev, [sessionId]: snapshot.status }
        ));
      })
      .catch(() => undefined);
  };

  if (waiting.length > 0) {
    const primary = waiting[0];
    return (
      <>
        <Alert
          variant="warning"
          size="sm"
          role="status"
          data-slot="workbench-orchestrated-waiting-alert"
        >
          <TriangleAlertIcon aria-hidden="true" />
          <AlertTitle>{t('ai.workbench.orchestration.waitingTitle')}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1">
              {t('ai.workbench.orchestration.waitingDetail', { title: primary.title })}
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="soft"
                size="sm"
                className="shrink-0"
                onClick={() => setInlineApprovalTarget(primary)}
              >
                {t('ai.workbench.orchestration.approveHere')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="shrink-0"
                onClick={() => openSession(primary.sessionId)}
              >
                {t('ai.workbench.orchestration.open')}
              </Button>
            </span>
          </AlertDescription>
        </Alert>
        <WorkbenchInlineApprovalDialog
          open={activeApprovalTarget !== null}
          sessionId={activeApprovalTarget?.sessionId ?? null}
          sessionTitle={activeApprovalTarget?.title ?? ''}
          onOpenChange={(open) => {
            if (!open) {
              const closedId = activeApprovalTarget?.sessionId;
              setInlineApprovalTarget(null);
              if (closedId) refreshSessionStatus(closedId);
            }
          }}
          onOpenTerminalSession={openSession}
          loadPendingApproval={loadPendingApproval}
          approveTool={approveTool}
          rejectTool={rejectTool}
        />
      </>
    );
  }

  return (
    <div
      data-slot="workbench-orchestrated-running-bar"
      role="status"
      className="flex min-h-8 min-w-0 items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-1 text-xs"
    >
      <span className="inline-flex min-w-0 flex-1 items-center gap-1 text-muted-foreground">
        <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {t('ai.workbench.orchestration.running', { count: running.length })}
        </span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="h-7 shrink-0 px-1.5 text-xs"
        onClick={() => openSession(running[0].sessionId)}
      >
        {t('ai.workbench.orchestration.open')}
      </Button>
    </div>
  );
}
