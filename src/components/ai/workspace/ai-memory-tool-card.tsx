import { useState } from 'react';
import { BookmarkIcon, CheckIcon, PinIcon, RotateCcwIcon, XIcon } from 'lucide-react';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import { documentMessageSummary } from '@/lib/ai/document-message';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { dispatchAppAction } from '@/lib/app-actions/registry';
import {
  invokeDecideAgentMemoryProposal,
  invokeDeleteAgentMemory,
  invokeUpdateAgentMemory,
} from '@/lib/ipc/tauri';
import type { AgentMemoryScope } from '@/types/agent-memory';

type ToolNode = AiConversationNodeOf<'tool'>;
type UnknownRecord = Record<string, unknown>;

export const AGENT_MEMORY_UPDATED_EVENT = 'shellspan:agent-memory-updated';

export function notifyAgentMemoryUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AGENT_MEMORY_UPDATED_EVENT));
  }
}

function asRecord(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export interface RecordedHostFactItem {
  readonly id: string;
  readonly action: 'inserted' | 'updated' | 'removed';
  readonly factKey: string;
  readonly content: string | null;
  readonly previousContent: string | null;
}

export interface RecordHostFactsPayload {
  readonly profileId: string | null;
  readonly applied: readonly RecordedHostFactItem[];
  readonly skippedCount: number;
}

export function extractRecordHostFactsPayload(node: ToolNode): RecordHostFactsPayload | null {
  if (node.name !== 'record_host_facts' && node.nativeName !== 'record_host_facts') return null;
  const output = asRecord(node.output);
  if (!output) return null;
  const rawApplied = Array.isArray(output.applied) ? output.applied : [];
  const applied: RecordedHostFactItem[] = [];
  for (const raw of rawApplied) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const id = asString(rec.id);
    const factKey = asString(rec.factKey);
    const rawAction = asString(rec.action);
    const action: RecordedHostFactItem['action'] =
      rawAction === 'updated' || rawAction === 'removed' ? rawAction : 'inserted';
    if (!id || !factKey) continue;
    applied.push({
      id,
      action,
      factKey,
      content: asString(rec.content),
      previousContent: asString(rec.previousContent),
    });
  }
  const skippedCount = Array.isArray(output.skipped) ? output.skipped.length : 0;
  return {
    profileId: asString(output.profileId),
    applied,
    skippedCount,
  };
}

export function localizedRecordHostFactsSummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  const payload = extractRecordHostFactsPayload(node);
  if (!payload) return null;
  if (payload.applied.length === 0) {
    return t('ai.workspace.tool.memory.factsNoChanges');
  }
  return t('ai.workspace.tool.memory.factsRecordedCount', { count: payload.applied.length });
}

export interface ProposeMemoryPayload {
  readonly proposalId: string;
  readonly mode: 'create' | 'update' | 'delete';
  readonly scope: AgentMemoryScope;
  readonly profileId: string | null;
  readonly kind: 'preference' | 'rule';
  readonly content: string;
  readonly reason: string | null;
  readonly initialStatus: 'proposed' | 'alreadyActive';
}

export function extractProposeMemoryPayload(node: ToolNode): ProposeMemoryPayload | null {
  if (node.name !== 'propose_memory' && node.nativeName !== 'propose_memory') return null;
  const output = asRecord(node.output);
  if (!output) return null;
  const proposalId = asString(output.proposalId);
  const content = asString(output.content);
  if (!proposalId || !content) return null;
  const rawMode = asString(output.mode);
  const mode: ProposeMemoryPayload['mode'] =
    rawMode === 'update' || rawMode === 'delete' ? rawMode : 'create';
  const rawScope = asString(output.scope);
  const scope: AgentMemoryScope = rawScope === 'profile' ? 'profile' : 'user';
  const rawKind = asString(output.kind);
  const kind: ProposeMemoryPayload['kind'] = rawKind === 'rule' ? 'rule' : 'preference';
  const rawStatus = asString(output.status);
  const initialStatus: ProposeMemoryPayload['initialStatus'] =
    rawStatus === 'alreadyActive' ? 'alreadyActive' : 'proposed';
  return {
    proposalId,
    mode,
    scope,
    profileId: asString(output.profileId),
    kind,
    content,
    reason: asString(output.reason),
    initialStatus,
  };
}

export function localizedProposeMemorySummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  const payload = extractProposeMemoryPayload(node);
  if (!payload) return null;
  const scopeLabel = payload.scope === 'profile'
    ? t('ai.memory.scope.profile')
    : t('ai.memory.scope.user');
  return `${scopeLabel}${t('ai.workspace.turnProcess.separator')}${payload.content}`;
}

export function RecordHostFactsSurface({
  payload,
}: {
  readonly payload: RecordHostFactsPayload;
}) {
  const { t } = useI18n();
  const { error: showError, success: showSuccess } = useToast();
  const [undoneIds, setUndoneIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);

  const handleUndo = async (item: RecordedHostFactItem) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      if (item.action === 'updated' && item.previousContent) {
        await invokeUpdateAgentMemory({ id: item.id, content: item.previousContent });
      } else {
        await invokeDeleteAgentMemory(item.id);
      }
      setUndoneIds((prev) => new Set(prev).add(item.id));
      notifyAgentMemoryUpdated();
      showSuccess(t('ai.workspace.tool.memory.factUndone'));
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const handlePin = async (item: RecordedHostFactItem) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await invokeUpdateAgentMemory({ id: item.id, pinned: true });
      setPinnedIds((prev) => new Set(prev).add(item.id));
      notifyAgentMemoryUpdated();
      showSuccess(t('ai.workspace.tool.memory.factPinned'));
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden"
      data-ai-tool-view="record-host-facts"
    >
      {payload.applied.length === 0 ? (
        <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground">
          {t('ai.workspace.tool.memory.factsNoChanges')}
        </div>
      ) : (
        <ul className="m-0 flex min-w-0 list-none flex-col divide-y divide-border/50 p-0 font-sans text-xs">
          {payload.applied.map((item) => {
            const isUndone = undoneIds.has(item.id);
            const isPinned = pinnedIds.has(item.id);
            return (
              <li
                key={`${item.id}-${item.factKey}`}
                className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3.5 py-2"
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <code className="shrink-0 font-mono text-[11px] text-muted-foreground">
                    {item.factKey}
                  </code>
                  <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-foreground">
                    {item.action === 'removed'
                      ? t('ai.workspace.tool.memory.factRemovedValue', { value: item.previousContent ?? '' })
                      : (item.content ?? '')}
                  </span>
                  {isUndone && (
                    <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                      {t('ai.workspace.tool.memory.undoneBadge')}
                    </Badge>
                  )}
                  {isPinned && !isUndone && (
                    <Badge variant="secondary" size="sm" className={BADGE_TONES.emerald}>
                      {t('ai.memory.badge.pinned')}
                    </Badge>
                  )}
                </div>
                {item.action !== 'removed' && !isUndone && (
                  <div className="-mr-1.5 flex shrink-0 items-center gap-0.5">
                    {!isPinned && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="text-muted-foreground hover:text-foreground"
                        disabled={busyId === item.id}
                        onClick={() => { void handlePin(item); }}
                      >
                        {t('ai.memory.action.pin')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="text-muted-foreground hover:text-foreground"
                      disabled={busyId === item.id}
                      onClick={() => { void handleUndo(item); }}
                    >
                      {t('ai.memory.action.undo')}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function ProposeMemoryInlineCard({
  payload,
}: {
  readonly payload: ProposeMemoryPayload;
}) {
  const { t } = useI18n();
  const { error: showError, success: showSuccess } = useToast();
  const [selectedScope, setSelectedScope] = useState<AgentMemoryScope>(payload.scope);
  const [resolved, setResolved] = useState<'pending' | 'saved' | 'deleted' | 'dismissed' | 'alreadyActive'>(
    payload.initialStatus === 'alreadyActive' ? 'alreadyActive' : 'pending',
  );
  const [busy, setBusy] = useState(false);

  const canSwitchScope = payload.mode === 'create' && Boolean(payload.profileId);

  const handleDecide = async (action: 'save' | 'dismiss') => {
    if (busy || resolved !== 'pending') return;
    setBusy(true);
    try {
      const result = await invokeDecideAgentMemoryProposal({
        id: payload.proposalId,
        action,
        scope: action === 'save' && payload.mode === 'create' ? selectedScope : undefined,
        profileId: action === 'save' && selectedScope === 'profile'
          ? (payload.profileId ?? undefined)
          : undefined,
      });
      setResolved(result.status);
      notifyAgentMemoryUpdated();
      if (result.status === 'saved') {
        showSuccess(t('ai.workspace.tool.memory.proposalSaved'));
      } else if (result.status === 'deleted') {
        showSuccess(t('ai.workspace.tool.memory.proposalDeleted'));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('already been resolved') || message.includes('was not found')) {
        setResolved(action === 'dismiss' ? 'dismissed' : 'saved');
      } else {
        showError(message);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="my-1 ml-1 flex min-w-0 max-w-[calc(100%-4px)] flex-col gap-2 rounded-[var(--ai-content-radius)] border border-[var(--ai-border-soft)] bg-card px-3.5 py-2.5 font-sans text-xs ai-selectable-content"
      data-ai-memory-proposal={payload.proposalId}
      data-ai-memory-status={resolved}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <BookmarkIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="font-medium text-foreground">
            {payload.mode === 'delete'
              ? t('ai.workspace.tool.memory.proposeDeleteTitle')
              : payload.mode === 'update'
                ? t('ai.workspace.tool.memory.proposeUpdateTitle')
                : t('ai.workspace.tool.memory.proposeCreateTitle')}
          </span>
          <Badge variant="secondary" size="sm" className={selectedScope === 'profile' ? BADGE_TONES.sky : BADGE_TONES.neutral}>
            {selectedScope === 'profile' ? t('ai.memory.scope.profile') : t('ai.memory.scope.user')}
          </Badge>
        </div>

        {resolved === 'saved' && (
          <Badge variant="secondary" size="sm" className={BADGE_TONES.emerald}>
            <CheckIcon aria-hidden="true" className="size-3" />
            <span>{t('ai.workspace.tool.memory.statusSaved')}</span>
          </Badge>
        )}
        {resolved === 'deleted' && (
          <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
            <span>{t('ai.workspace.tool.memory.statusDeleted')}</span>
          </Badge>
        )}
        {resolved === 'dismissed' && (
          <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
            <XIcon aria-hidden="true" className="size-3" />
            <span>{t('ai.workspace.tool.memory.statusDismissed')}</span>
          </Badge>
        )}
        {resolved === 'alreadyActive' && (
          <Badge variant="secondary" size="sm" className={BADGE_TONES.emerald}>
            <span>{t('ai.workspace.tool.memory.statusAlreadyActive')}</span>
          </Badge>
        )}
      </div>

      <p className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground">
        {payload.content}
      </p>

      {payload.reason && (
        <p className="min-w-0 [overflow-wrap:anywhere] text-[11px] text-muted-foreground">
          {payload.reason}
        </p>
      )}

      {resolved === 'pending' && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          {canSwitchScope ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="-ml-2"
              disabled={busy}
              onClick={() => setSelectedScope((prev) => (prev === 'profile' ? 'user' : 'profile'))}
            >
              {selectedScope === 'profile'
                ? t('ai.workspace.tool.memory.switchToUserScope')
                : t('ai.workspace.tool.memory.switchToProfileScope')}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => { void handleDecide('dismiss'); }}
            >
              {t('ai.memory.action.dismiss')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="soft"
              disabled={busy}
              onClick={() => { void handleDecide('save'); }}
            >
              {payload.mode === 'delete'
                ? t('ai.memory.action.confirmDelete')
                : t('ai.memory.action.save')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function ProposeMemorySurface({
  payload,
}: {
  readonly payload: ProposeMemoryPayload;
}) {
  return <ProposeMemoryInlineCard payload={payload} />;
}

export interface RecalledSessionItem {
  readonly id: string;
  readonly sessionId: string;
  readonly hostLabel: string | null;
  readonly sessionTitle: string | null;
  readonly userRequest: string;
  readonly outcomeSummary: string;
  readonly commandsSummary: string | null;
  readonly updatedAt: number | null;
}

export interface RecallHostHistoryPayload {
  readonly query: string;
  readonly matches: readonly RecalledSessionItem[];
}

export function formatLocalizedRelativeTime(
  timestampMs: number | null,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  if (timestampMs === null || !Number.isFinite(timestampMs) || timestampMs <= 0) return null;
  const deltaMs = Math.max(0, Date.now() - timestampMs);
  const hours = Math.floor(deltaMs / (60 * 60 * 1000));
  if (hours < 1) return t('ai.memory.time.justNow');
  if (hours < 24) return t('ai.memory.time.hoursAgo', { hours });
  const days = Math.floor(hours / 24);
  return t('ai.memory.time.daysAgo', { days });
}

export function extractRecallHostHistoryPayload(node: ToolNode): RecallHostHistoryPayload | null {
  if (node.name !== 'recall_host_history' && node.nativeName !== 'recall_host_history') return null;
  const output = asRecord(node.output);
  if (!output) return null;
  const query = asString(output.query) ?? '';
  const rawMatches = Array.isArray(output.matches) ? output.matches : [];
  const matches: RecalledSessionItem[] = [];
  for (const raw of rawMatches) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const id = asString(rec.id);
    const sessionId = asString(rec.sessionId);
    const userRequest = asString(rec.userRequest);
    const outcomeSummary = asString(rec.outcomeSummary);
    if (!id || !sessionId || !userRequest || !outcomeSummary) continue;
    const rawUpdatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
      ? rec.updatedAt
      : null;
    matches.push({
      id,
      sessionId,
      hostLabel: asString(rec.hostLabel),
      sessionTitle: asString(rec.sessionTitle),
      userRequest,
      outcomeSummary,
      commandsSummary: asString(rec.commandsSummary),
      updatedAt: rawUpdatedAt,
    });
  }
  return { query, matches };
}

export function localizedRecallHostHistorySummary(
  node: ToolNode,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  const payload = extractRecallHostHistoryPayload(node);
  if (!payload) return null;
  if (payload.matches.length === 0) {
    return t('ai.workspace.tool.memory.recallEmpty', { query: payload.query });
  }
  return t('ai.workspace.tool.memory.recallCount', {
    count: payload.matches.length,
    query: payload.query,
  });
}

export function RecallHostHistorySurface({
  payload,
}: {
  readonly payload: RecallHostHistoryPayload;
}) {
  const { t } = useI18n();
  const { error: showError } = useToast();

  const handleOpenSession = (sessionId: string) => {
    const result = dispatchAppAction(
      { type: 'openAgentSession', agentSessionId: sessionId },
      { source: 'user' },
    );
    if (result.status === 'targetNotFound' || result.status === 'invalidPayload') {
      showError(t('ai.workspace.tool.memory.recallOpenFailed'));
    }
  };

  return (
    <div
      className="ai-read-block my-1 ml-1 min-w-0 max-w-[calc(100%-4px)] overflow-hidden ai-selectable-content"
      data-ai-tool-view="recall-host-history"
    >
      {payload.matches.length === 0 ? (
        <div className="px-3.5 py-2.5 font-sans text-xs text-muted-foreground">
          {t('ai.workspace.tool.memory.recallEmpty', { query: payload.query })}
        </div>
      ) : (
        <ul className="m-0 flex min-w-0 list-none flex-col divide-y divide-border/50 p-0 font-sans text-xs">
          {payload.matches.map((item) => {
            const timeLabel = formatLocalizedRelativeTime(item.updatedAt, t);
            const metaParts = [item.hostLabel, timeLabel].filter(Boolean);
            return (
              <li
                key={item.id}
                className="flex min-w-0 flex-col gap-1 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="font-medium text-foreground">
                      {item.sessionTitle ?? t('ai.workspace.tool.memory.recallUntitled')}
                    </span>
                    {metaParts.length > 0 && (
                      <span className="text-[11px] text-muted-foreground">
                        {metaParts.join(' · ')}
                      </span>
                    )}
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="-mr-1.5 text-muted-foreground hover:text-foreground"
                    onClick={() => handleOpenSession(item.sessionId)}
                  >
                    {t('ai.workspace.tool.memory.recallOpenSession')}
                  </Button>
                </div>
                <p className="min-w-0 [overflow-wrap:anywhere] text-[11px] text-muted-foreground">
                  {documentMessageSummary(item.userRequest)}
                </p>
                <p className="min-w-0 leading-relaxed [overflow-wrap:anywhere] text-foreground">
                  {item.outcomeSummary}
                </p>
                {item.commandsSummary && (
                  <code className="block min-w-0 truncate pt-0.5 font-mono text-[11px] text-muted-foreground">
                    $ {item.commandsSummary}
                  </code>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export { PinIcon, RotateCcwIcon };
