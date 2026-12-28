import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PinIcon, PinOffIcon, RotateCcwIcon, Trash2Icon, TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  CompactDialogBody,
  CompactDialogContent,
  CompactDialogFooter,
  CompactDialogHeader,
} from '@/components/ui/compact-dialog';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import {
  invokeClearAgentMemories,
  invokeCreateAgentMemory,
  invokeDecideAgentMemoryProposal,
  invokeDeleteAgentMemory,
  invokeListAgentMemories,
  invokeUpdateAgentMemory,
} from '@/lib/ipc/tauri';
import { cn } from '@/lib/utils';
import type { AgentMemoryEntry } from '@/types/agent-memory';
import {
  AGENT_MEMORY_UPDATED_EVENT,
  formatLocalizedRelativeTime,
  notifyAgentMemoryUpdated,
} from './ai-memory-tool-card';

const MAX_HOST_MEMORY_BYTES = 3 * 1024;
const MAX_USER_MEMORY_BYTES = 2 * 1024;

type MemoryTab = 'host' | 'user';

export interface AiSessionMemoryDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly profileId: string | null;
  readonly hostLabel?: string | null;
  readonly initialTab?: MemoryTab;
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  return Number.isInteger(kib) ? `${kib} KiB` : `${kib.toFixed(1)} KiB`;
}

function estimateMemoryBudget(
  entries: readonly AgentMemoryEntry[],
  scope: 'profile' | 'user',
): { tokens: number; used: string; limit: string } {
  const limitBytes = scope === 'profile' ? MAX_HOST_MEMORY_BYTES : MAX_USER_MEMORY_BYTES;
  let bytes = 0;
  for (const entry of entries) {
    if (entry.status !== 'active') continue;
    const prefix = entry.factKey ? `- ${entry.factKey}: ` : `- [${entry.id}] `;
    bytes += utf8ByteLength(`${prefix}${entry.content}\n`);
  }
  const tokens = bytes === 0 ? 0 : Math.max(12, Math.round(bytes / 3.2));
  return {
    tokens,
    used: formatByteSize(bytes),
    limit: formatByteSize(limitBytes),
  };
}

export function AiSessionMemoryDialog({
  open,
  onOpenChange,
  profileId,
  hostLabel,
  initialTab,
}: AiSessionMemoryDialogProps) {
  const { t } = useI18n();
  const { error: showError, success: showSuccess } = useToast();
  const hasHost = Boolean(profileId);
  const [activeTab, setActiveTab] = useState<MemoryTab>(() => (
    hasHost ? (initialTab ?? 'host') : 'user'
  ));
  const [hostEntries, setHostEntries] = useState<AgentMemoryEntry[]>([]);
  const [userEntries, setUserEntries] = useState<AgentMemoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const requestSeqRef = useRef(0);
  const wasOpenRef = useRef(false);
  const suppressNextUpdateEventRef = useRef(false);

  const effectiveTab: MemoryTab = hasHost ? activeTab : 'user';

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setActiveTab(hasHost ? (initialTab ?? 'host') : 'user');
      setDraft('');
    }
    if (!open) {
      setClearOpen(false);
    }
    wasOpenRef.current = open;
  }, [hasHost, initialTab, open]);

  useEffect(() => {
    if (!hasHost && activeTab === 'host') {
      setActiveTab('user');
    }
  }, [activeTab, hasHost]);

  const refresh = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const [nextHost, nextUser] = await Promise.all([
        profileId
          ? invokeListAgentMemories({ scope: 'profile', profileId })
          : Promise.resolve<AgentMemoryEntry[]>([]),
        invokeListAgentMemories({ scope: 'user' }),
      ]);
      if (requestSeqRef.current !== seq) return;
      setHostEntries(nextHost);
      setUserEntries(nextUser);
    } catch (error) {
      if (requestSeqRef.current !== seq) return;
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      if (requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [profileId, showError]);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const handleExternalUpdate = () => {
      if (suppressNextUpdateEventRef.current) {
        suppressNextUpdateEventRef.current = false;
        return;
      }
      void refresh();
    };
    window.addEventListener(AGENT_MEMORY_UPDATED_EVENT, handleExternalUpdate);
    return () => {
      window.removeEventListener(AGENT_MEMORY_UPDATED_EVENT, handleExternalUpdate);
    };
  }, [open, refresh]);

  const emitMemoryUpdated = useCallback(() => {
    suppressNextUpdateEventRef.current = true;
    notifyAgentMemoryUpdated();
  }, []);

  const hostSections = useMemo(() => {
    const pending: AgentMemoryEntry[] = [];
    const stale: AgentMemoryEntry[] = [];
    const rules: AgentMemoryEntry[] = [];
    const facts: AgentMemoryEntry[] = [];
    for (const entry of hostEntries) {
      if (entry.status === 'proposed') {
        pending.push(entry);
      } else if (entry.status === 'stale') {
        stale.push(entry);
      } else if (entry.status === 'active') {
        if (entry.kind === 'fact' && !entry.pinned) {
          facts.push(entry);
        } else {
          rules.push(entry);
        }
      }
    }
    return {
      pending,
      stale,
      rules,
      facts,
      activeCount: rules.length + facts.length,
    };
  }, [hostEntries]);

  const userSections = useMemo(() => {
    const pending: AgentMemoryEntry[] = [];
    const active: AgentMemoryEntry[] = [];
    for (const entry of userEntries) {
      if (entry.status === 'proposed') {
        pending.push(entry);
      } else if (entry.status === 'active') {
        active.push(entry);
      }
    }
    return {
      pending,
      active,
      activeCount: active.length,
    };
  }, [userEntries]);

  const budget = useMemo(() => (
    effectiveTab === 'host'
      ? estimateMemoryBudget(hostEntries, 'profile')
      : estimateMemoryBudget(userEntries, 'user')
  ), [effectiveTab, hostEntries, userEntries]);

  const currentScopeEntries = effectiveTab === 'host' ? hostEntries : userEntries;

  const handleAdd = async (event: React.FormEvent) => {
    event.preventDefault();
    const content = draft.trim();
    if (!content || adding) return;
    if (effectiveTab === 'host' && !profileId) return;
    setAdding(true);
    try {
      if (effectiveTab === 'host' && profileId) {
        await invokeCreateAgentMemory({
          scope: 'profile',
          profileId,
          kind: 'rule',
          content,
          pinned: true,
        });
        showSuccess(t('connection.memory.ruleAdded'));
      } else {
        await invokeCreateAgentMemory({
          scope: 'user',
          kind: 'preference',
          content,
          pinned: true,
        });
        showSuccess(t('settings.ai.memory.added'));
      }
      setDraft('');
      emitMemoryUpdated();
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setAdding(false);
    }
  };

  const handleTogglePin = async (entry: AgentMemoryEntry) => {
    if (busyId) return;
    setBusyId(entry.id);
    try {
      await invokeUpdateAgentMemory({ id: entry.id, pinned: !entry.pinned });
      emitMemoryUpdated();
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const handleRestoreStale = async (entry: AgentMemoryEntry) => {
    if (busyId) return;
    setBusyId(entry.id);
    try {
      await invokeUpdateAgentMemory({ id: entry.id, status: 'active' });
      emitMemoryUpdated();
      await refresh();
      showSuccess(t('connection.memory.restored'));
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const handleDecideProposal = async (entry: AgentMemoryEntry, action: 'save' | 'dismiss') => {
    if (busyId) return;
    setBusyId(entry.id);
    try {
      await invokeDecideAgentMemoryProposal({ id: entry.id, action });
      emitMemoryUpdated();
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (entry: AgentMemoryEntry) => {
    if (busyId) return;
    setBusyId(entry.id);
    try {
      await invokeDeleteAgentMemory(entry.id);
      emitMemoryUpdated();
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const handleClearScope = async () => {
    if (clearing) return;
    if (effectiveTab === 'host' && !profileId) return;
    setClearing(true);
    try {
      if (effectiveTab === 'host' && profileId) {
        await invokeClearAgentMemories({ scope: 'profile', profileId });
        showSuccess(t('connection.memory.cleared'));
      } else {
        await invokeClearAgentMemories({ scope: 'user' });
        showSuccess(t('settings.ai.memory.cleared'));
      }
      setClearOpen(false);
      emitMemoryUpdated();
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setClearing(false);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange} disablePointerDismissal>
        <CompactDialogContent className="flex h-[min(560px,calc(100vh-5rem))] max-h-[min(560px,calc(100vh-5rem))] flex-col sm:max-w-xl">
          <CompactDialogHeader
            title={(
              <span className="flex flex-wrap items-center gap-1.5">
                <span>{t('ai.workspace.memoryDialog.title')}</span>
                <Badge
                  variant="secondary"
                  size="sm"
                  className={cn('font-mono tabular-nums', BADGE_TONES.neutral)}
                >
                  {t('ai.workspace.memoryDialog.budget', budget)}
                </Badge>
              </span>
            )}
            description={t('ai.workspace.memoryDialog.description')}
          />

          <CompactDialogBody className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden px-0">
            {hasHost && (
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4">
                <ToggleGroup
                  variant="surface"
                  spacing={0.5}
                  value={[effectiveTab]}
                  onValueChange={(next) => {
                    const selected = next[0];
                    if (selected === 'host' || selected === 'user') {
                      setActiveTab(selected);
                      setDraft('');
                    }
                  }}
                >
                  <ToggleGroupItem value="host" size="sm">
                    {t('ai.workspace.memoryDialog.tab.host', { count: hostSections.activeCount })}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="user" size="sm">
                    {t('ai.workspace.memoryDialog.tab.user', { count: userSections.activeCount })}
                  </ToggleGroupItem>
                </ToggleGroup>
                {hostLabel && effectiveTab === 'host' && (
                  <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                    {hostLabel}
                  </span>
                )}
              </div>
            )}

            <form
              onSubmit={(event) => { void handleAdd(event); }}
              className="-my-1 flex shrink-0 items-center gap-2 px-4 py-1"
            >
              <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={
                  effectiveTab === 'host'
                    ? t('connection.memory.addRulePlaceholder')
                    : t('settings.ai.memory.addPlaceholder')
                }
                maxLength={240}
                disabled={adding}
                className="h-8 min-w-0 flex-1 text-xs"
              />
              <Button type="submit" size="sm" disabled={adding || !draft.trim()}>
                {effectiveTab === 'host'
                  ? t('connection.memory.addRule')
                  : t('settings.ai.memory.add')}
              </Button>
            </form>

            <ScrollArea size="default" className="min-h-0 min-w-0 flex-1">
              <ScrollAreaContent className="flex min-h-full w-full min-w-0 select-text flex-col gap-3 px-4 pb-1">
                {effectiveTab === 'host' ? (
                  <>
                    {hostSections.stale.length > 0 && (
                      <Alert variant="warning" surface="soft" size="sm">
                        <TriangleAlertIcon aria-hidden="true" />
                        <AlertDescription>{t('connection.memory.staleNotice')}</AlertDescription>
                      </Alert>
                    )}

                    {hostSections.pending.length > 0 && (
                      <section className="flex flex-col gap-1.5">
                        <h4 className="text-xs font-medium text-foreground">
                          {t('connection.memory.section.pending', { count: hostSections.pending.length })}
                        </h4>
                        {hostSections.pending.map((entry) => (
                          <div
                            key={entry.id}
                            className="flex min-w-0 flex-col gap-1.5 rounded-md border border-app-border bg-muted/30 px-3 py-2 text-xs"
                          >
                            <p className="min-w-0 wrap-anywhere text-foreground">{entry.content}</p>
                            {entry.reason && (
                              <p className="min-w-0 wrap-anywhere text-[11px] text-muted-foreground">
                                {entry.reason}
                              </p>
                            )}
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={busyId === entry.id}
                                onClick={() => { void handleDecideProposal(entry, 'dismiss'); }}
                              >
                                {t('ai.memory.action.dismiss')}
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="soft"
                                disabled={busyId === entry.id}
                                onClick={() => { void handleDecideProposal(entry, 'save'); }}
                              >
                                {t('ai.memory.action.save')}
                              </Button>
                            </div>
                          </div>
                        ))}
                      </section>
                    )}

                    {hostSections.stale.length > 0 && (
                      <section className="flex flex-col gap-1.5">
                        <h4 className="text-xs font-medium text-foreground">
                          {t('connection.memory.section.stale', { count: hostSections.stale.length })}
                        </h4>
                        {hostSections.stale.map((entry) => (
                          <div
                            key={entry.id}
                            className="flex min-w-0 items-start justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs"
                          >
                            <p className="min-w-0 flex-1 wrap-anywhere text-foreground">{entry.content}</p>
                            <div className="flex shrink-0 items-center gap-1">
                              <Tooltip>
                                <TooltipTrigger
                                  render={(
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      aria-label={t('connection.memory.restoreAction')}
                                      disabled={busyId === entry.id}
                                      onClick={() => { void handleRestoreStale(entry); }}
                                    >
                                      <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                                    </Button>
                                  )}
                                />
                                <TooltipContent>{t('connection.memory.restoreAction')}</TooltipContent>
                              </Tooltip>
                              <Tooltip>
                                <TooltipTrigger
                                  render={(
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      aria-label={t('common.delete')}
                                      disabled={busyId === entry.id}
                                      onClick={() => { void handleDelete(entry); }}
                                    >
                                      <Trash2Icon className="size-3.5" aria-hidden="true" />
                                    </Button>
                                  )}
                                />
                                <TooltipContent>{t('common.delete')}</TooltipContent>
                              </Tooltip>
                            </div>
                          </div>
                        ))}
                      </section>
                    )}

                    {hostSections.rules.length > 0 && (
                      <section className="flex flex-col gap-1.5">
                        <h4 className="text-xs font-medium text-foreground">
                          {t('connection.memory.section.rules', { count: hostSections.rules.length })}
                        </h4>
                        {hostSections.rules.map((entry) => (
                          <div
                            key={entry.id}
                            className="flex min-w-0 flex-col gap-1 rounded-md border border-app-border bg-card px-3 py-2 text-xs"
                          >
                            <div className="flex min-w-0 items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                {entry.factKey && (
                                  <span className="font-mono text-[11px] leading-4 font-medium text-foreground/75">
                                    {entry.factKey}
                                  </span>
                                )}
                                <Badge variant="secondary" size="sm" className={BADGE_TONES.emerald}>
                                  {t('ai.memory.badge.pinned')}
                                </Badge>
                              </div>
                              <div className="-mr-1 flex shrink-0 items-center gap-1">
                                {entry.kind === 'fact' && (
                                  <Tooltip>
                                    <TooltipTrigger
                                      render={(
                                        <Button
                                          type="button"
                                          size="icon-xs"
                                          variant="ghost"
                                          className="text-muted-foreground hover:text-foreground"
                                          aria-label={t('ai.memory.action.unpin')}
                                          disabled={busyId === entry.id}
                                          onClick={() => { void handleTogglePin(entry); }}
                                        >
                                          <PinOffIcon className="size-3.5" aria-hidden="true" />
                                        </Button>
                                      )}
                                    />
                                    <TooltipContent>{t('ai.memory.action.unpin')}</TooltipContent>
                                  </Tooltip>
                                )}
                                <Tooltip>
                                  <TooltipTrigger
                                    render={(
                                      <Button
                                        type="button"
                                        size="icon-xs"
                                        variant="ghost"
                                        className="text-muted-foreground hover:text-foreground"
                                        aria-label={t('common.delete')}
                                        disabled={busyId === entry.id}
                                        onClick={() => { void handleDelete(entry); }}
                                      >
                                        <Trash2Icon className="size-3.5" aria-hidden="true" />
                                      </Button>
                                    )}
                                  />
                                  <TooltipContent>{t('common.delete')}</TooltipContent>
                                </Tooltip>
                              </div>
                            </div>
                            <p className="min-w-0 wrap-anywhere leading-relaxed text-foreground">{entry.content}</p>
                          </div>
                        ))}
                      </section>
                    )}

                    {hostSections.facts.length > 0 && (
                      <section className="flex flex-col gap-1.5">
                        <h4 className="text-xs font-medium text-foreground">
                          {t('connection.memory.section.facts', { count: hostSections.facts.length })}
                        </h4>
                        {hostSections.facts.map((entry) => {
                          const ageLabel = formatLocalizedRelativeTime(entry.verifiedAt, t);
                          const hasMetaHeader = Boolean(entry.factKey || ageLabel);
                          const actions = (
                            <div className="-mr-1 flex shrink-0 items-center gap-1">
                              <Tooltip>
                                <TooltipTrigger
                                  render={(
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      className="text-muted-foreground hover:text-foreground"
                                      aria-label={t('ai.memory.action.pin')}
                                      disabled={busyId === entry.id}
                                      onClick={() => { void handleTogglePin(entry); }}
                                    >
                                      <PinIcon className="size-3.5" aria-hidden="true" />
                                    </Button>
                                  )}
                                />
                                <TooltipContent>{t('ai.memory.action.pin')}</TooltipContent>
                              </Tooltip>
                              <Tooltip>
                                <TooltipTrigger
                                  render={(
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      className="text-muted-foreground hover:text-foreground"
                                      aria-label={t('common.delete')}
                                      disabled={busyId === entry.id}
                                      onClick={() => { void handleDelete(entry); }}
                                    >
                                      <Trash2Icon className="size-3.5" aria-hidden="true" />
                                    </Button>
                                  )}
                                />
                                <TooltipContent>{t('common.delete')}</TooltipContent>
                              </Tooltip>
                            </div>
                          );
                          return hasMetaHeader ? (
                            <div
                              key={entry.id}
                              className="flex min-w-0 flex-col gap-1 rounded-md border border-app-border/80 bg-muted/30 px-3 py-2 text-xs"
                            >
                              <div className="flex min-w-0 items-center justify-between gap-2">
                                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                  {entry.factKey && (
                                    <span className="font-mono text-[11px] leading-4 font-medium text-foreground/75">
                                      {entry.factKey}
                                    </span>
                                  )}
                                  {ageLabel && (
                                    <span className="text-[11px] leading-4 text-muted-foreground tabular-nums">
                                      {ageLabel}
                                    </span>
                                  )}
                                </div>
                                {actions}
                              </div>
                              <p className="min-w-0 wrap-anywhere leading-relaxed text-foreground">{entry.content}</p>
                            </div>
                          ) : (
                            <div
                              key={entry.id}
                              className="flex min-w-0 items-start justify-between gap-2 rounded-md border border-app-border/80 bg-muted/30 px-3 py-2 text-xs"
                            >
                              <p className="min-w-0 flex-1 wrap-anywhere leading-relaxed text-foreground">{entry.content}</p>
                              {actions}
                            </div>
                          );
                        })}
                      </section>
                    )}

                    {!loading && hostEntries.length === 0 && (
                      <div className="my-auto flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-app-border bg-muted/30 px-4 py-8 text-center text-xs text-muted-foreground">
                        <p className="font-medium text-foreground">{t('connection.memory.emptyTitle')}</p>
                        <p>{t('connection.memory.emptyDescription')}</p>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    {userSections.pending.length > 0 && (
                      <section className="flex flex-col gap-1.5">
                        <h4 className="text-xs font-medium text-foreground">
                          {t('connection.memory.section.pending', { count: userSections.pending.length })}
                        </h4>
                        {userSections.pending.map((entry) => (
                          <div
                            key={entry.id}
                            className="flex min-w-0 flex-col gap-1.5 rounded-md border border-app-border bg-muted/30 px-3 py-2 text-xs"
                          >
                            <p className="min-w-0 wrap-anywhere text-foreground">{entry.content}</p>
                            {entry.reason && (
                              <p className="min-w-0 wrap-anywhere text-[11px] text-muted-foreground">
                                {entry.reason}
                              </p>
                            )}
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={busyId === entry.id}
                                onClick={() => { void handleDecideProposal(entry, 'dismiss'); }}
                              >
                                {t('ai.memory.action.dismiss')}
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="soft"
                                disabled={busyId === entry.id}
                                onClick={() => { void handleDecideProposal(entry, 'save'); }}
                              >
                                {t('ai.memory.action.save')}
                              </Button>
                            </div>
                          </div>
                        ))}
                      </section>
                    )}

                    {userSections.active.length > 0 && (
                      <section className="flex flex-col gap-1.5">
                        <div className="flex items-center gap-1.5">
                          <h4 className="text-xs font-medium text-foreground">
                            {t('settings.ai.memory.activeSection', { count: userSections.active.length })}
                          </h4>
                          <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                            {t('ai.memory.scope.user')}
                          </Badge>
                        </div>
                        {userSections.active.map((entry) => (
                          <div
                            key={entry.id}
                            className="flex min-w-0 items-start justify-between gap-2 rounded-md border border-app-border bg-card px-3 py-2 text-xs"
                          >
                            <p className="min-w-0 flex-1 wrap-anywhere text-foreground">{entry.content}</p>
                            <Tooltip>
                              <TooltipTrigger
                                render={(
                                  <Button
                                    type="button"
                                    size="icon-xs"
                                    variant="ghost"
                                    aria-label={t('common.delete')}
                                    disabled={busyId === entry.id}
                                    onClick={() => { void handleDelete(entry); }}
                                  >
                                    <Trash2Icon className="size-3.5" aria-hidden="true" />
                                  </Button>
                                )}
                              />
                              <TooltipContent>{t('common.delete')}</TooltipContent>
                            </Tooltip>
                          </div>
                        ))}
                      </section>
                    )}

                    {!loading && userEntries.length === 0 && (
                      <div className="my-auto flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-app-border bg-muted/30 px-4 py-8 text-center text-xs text-muted-foreground">
                        <p className="font-medium text-foreground">{t('settings.ai.memory.emptyTitle')}</p>
                        <p>{t('settings.ai.memory.emptyDescription')}</p>
                      </div>
                    )}
                  </>
                )}
              </ScrollAreaContent>
            </ScrollArea>
          </CompactDialogBody>

          <CompactDialogFooter className="flex shrink-0 items-center justify-between gap-2 sm:justify-between">
            <div className="mr-auto">
              {currentScopeEntries.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="destructiveSoft"
                  disabled={clearing}
                  onClick={() => setClearOpen(true)}
                >
                  {effectiveTab === 'host'
                    ? t('connection.memory.clearAll')
                    : t('settings.ai.memory.clearAll')}
                </Button>
              )}
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.close')}
            </Button>
          </CompactDialogFooter>
        </CompactDialogContent>
      </Dialog>

      <ConfirmationDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        title={
          effectiveTab === 'host'
            ? t('connection.memory.clearConfirmTitle')
            : t('settings.ai.memory.clearConfirmTitle')
        }
        description={
          effectiveTab === 'host'
            ? t('connection.memory.clearConfirmDescription')
            : t('settings.ai.memory.clearConfirmDescription')
        }
        confirmLabel={
          effectiveTab === 'host'
            ? t('connection.memory.clearAll')
            : t('settings.ai.memory.clearAll')
        }
        confirmVariant="destructive"
        confirmPending={clearing}
        onConfirm={() => { void handleClearScope(); }}
      />
    </>
  );
}
