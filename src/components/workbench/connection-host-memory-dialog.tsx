import { useCallback, useEffect, useMemo, useState } from 'react';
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
import { Dialog, DialogTrigger } from '@/components/ui/dialog';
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
  invokeDeleteAgentSessionDigest,
  invokeListAgentMemories,
  invokeListProfileSessionDigests,
  invokeProfileMemorySummary,
  invokeUpdateAgentMemory,
} from '@/lib/ipc/tauri';
import {
  formatLocalizedRelativeTime,
  notifyAgentMemoryUpdated,
} from '@/components/ai/workspace/ai-memory-tool-card';
import { documentMessageSummary } from '@/lib/ai/document-message';
import type {
  AgentMemoryEntry,
  AgentSessionDigest,
  ProfileMemorySummary,
} from '@/types/agent-memory';

export interface ConnectionHostMemoryDialogProps {
  profileId: string;
  disabled?: boolean;
  triggerLabel: string;
  triggerAriaLabel: string;
  triggerClassName?: string;
  onChanged?: (summary: ProfileMemorySummary) => void;
}

export function ConnectionHostMemoryDialog({
  profileId,
  disabled = false,
  triggerLabel,
  triggerAriaLabel,
  triggerClassName,
  onChanged,
}: ConnectionHostMemoryDialogProps) {
  const { t } = useI18n();
  const { error: showError, success: showSuccess } = useToast();
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<'entries' | 'digests'>('entries');
  const [entries, setEntries] = useState<AgentMemoryEntry[]>([]);
  const [digests, setDigests] = useState<AgentSessionDigest[]>([]);
  const [digestQuery, setDigestQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [digestsLoading, setDigestsLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [draftRule, setDraftRule] = useState('');
  const [adding, setAdding] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const refresh = useCallback(async (notifyParent = false) => {
    setLoading(true);
    try {
      const list = await invokeListAgentMemories({ scope: 'profile', profileId });
      setEntries(list);
      if (notifyParent && onChanged) {
        const summary = await invokeProfileMemorySummary(profileId);
        onChanged(summary);
      }
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [onChanged, profileId, showError]);

  const refreshDigests = useCallback(async (queryText: string) => {
    setDigestsLoading(true);
    try {
      const list = await invokeListProfileSessionDigests({
        profileId,
        query: queryText.trim() || undefined,
        limit: 25,
      });
      setDigests(list);
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setDigestsLoading(false);
    }
  }, [profileId, showError]);

  useEffect(() => {
    if (!open) return;
    void refresh(false);
  }, [open, refresh]);

  useEffect(() => {
    if (!open || activeTab !== 'digests') return;
    const timer = window.setTimeout(() => {
      void refreshDigests(digestQuery);
    }, digestQuery.trim() ? 150 : 0);
    return () => window.clearTimeout(timer);
  }, [activeTab, digestQuery, open, refreshDigests]);

  const { pendingProposals, staleEntries, pinnedRules, observedFacts } = useMemo(() => {
    const pending: AgentMemoryEntry[] = [];
    const stale: AgentMemoryEntry[] = [];
    const rules: AgentMemoryEntry[] = [];
    const facts: AgentMemoryEntry[] = [];
    for (const entry of entries) {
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
      pendingProposals: pending,
      staleEntries: stale,
      pinnedRules: rules,
      observedFacts: facts,
    };
  }, [entries]);

  const handleAddRule = async (event: React.FormEvent) => {
    event.preventDefault();
    const content = draftRule.trim();
    if (!content || adding) return;
    setAdding(true);
    try {
      await invokeCreateAgentMemory({
        scope: 'profile',
        profileId,
        kind: 'rule',
        content,
        pinned: true,
      });
      setDraftRule('');
      notifyAgentMemoryUpdated();
      await refresh(true);
      showSuccess(t('connection.memory.ruleAdded'));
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
      notifyAgentMemoryUpdated();
      await refresh(true);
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
      notifyAgentMemoryUpdated();
      await refresh(true);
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
      notifyAgentMemoryUpdated();
      await refresh(true);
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
      notifyAgentMemoryUpdated();
      await refresh(true);
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteDigest = async (digest: AgentSessionDigest) => {
    if (busyId) return;
    setBusyId(digest.id);
    try {
      await invokeDeleteAgentSessionDigest(digest.id);
      await refreshDigests(digestQuery);
      showSuccess(t('connection.memory.digestDeleted'));
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const handleClearAll = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      await invokeClearAgentMemories({ scope: 'profile', profileId });
      setClearConfirmOpen(false);
      notifyAgentMemoryUpdated();
      await refresh(true);
      setDigests([]);
      showSuccess(t('connection.memory.cleared'));
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setClearing(false);
    }
  };

  const hasAnyEntries = entries.length > 0 || digests.length > 0;

  return (
    <>
      <Dialog open={open} onOpenChange={setOpen} disablePointerDismissal>
        <DialogTrigger
          render={(
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              aria-label={triggerAriaLabel}
              className={triggerClassName}
            >
              {triggerLabel}
            </Button>
          )}
        />

        <CompactDialogContent className="flex h-[min(560px,calc(100vh-5rem))] max-h-[min(560px,calc(100vh-5rem))] flex-col sm:max-w-xl">
          <CompactDialogHeader
            title={t('connection.memory.dialogTitle')}
            description={t('connection.memory.dialogDescription')}
          />

          <CompactDialogBody className="flex min-h-0 min-w-0 flex-1 flex-col gap-2.5 overflow-hidden px-0">
            <div className="flex shrink-0 items-center justify-between gap-2 px-4">
              <ToggleGroup
                variant="surface"
                spacing={0.5}
                value={[activeTab]}
                onValueChange={(next) => {
                  const selected = next[0];
                  if (selected === 'entries' || selected === 'digests') {
                    setActiveTab(selected);
                  }
                }}
              >
                <ToggleGroupItem value="entries" size="sm">
                  {t('connection.memory.tab.entries')}
                </ToggleGroupItem>
                <ToggleGroupItem value="digests" size="sm">
                  {t('connection.memory.tab.digests')}
                </ToggleGroupItem>
              </ToggleGroup>
            </div>

            {activeTab === 'entries' ? (
              <form onSubmit={(event) => { void handleAddRule(event); }} className="-my-1 flex shrink-0 items-center gap-2 px-4 py-1">
                <Input
                  value={draftRule}
                  onChange={(event) => setDraftRule(event.target.value)}
                  placeholder={t('connection.memory.addRulePlaceholder')}
                  maxLength={240}
                  disabled={adding}
                  className="h-8 min-w-0 flex-1 text-xs"
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={adding || !draftRule.trim()}
                >
                  {t('connection.memory.addRule')}
                </Button>
              </form>
            ) : (
              <div className="-my-1 flex shrink-0 items-center gap-2 px-4 py-1">
                <Input
                  value={digestQuery}
                  onChange={(event) => setDigestQuery(event.target.value)}
                  placeholder={t('connection.memory.digestsSearchPlaceholder')}
                  maxLength={200}
                  className="h-8 min-w-0 flex-1 text-xs"
                />
              </div>
            )}

            <ScrollArea size="default" className="min-h-0 min-w-0 flex-1">
              <ScrollAreaContent
                className="flex min-h-full w-full min-w-0 select-text flex-col gap-3 px-4 pb-1"
                style={{ minWidth: 0 }}
              >
                {activeTab === 'digests' ? (
                  <>
                    {digests.map((digest) => {
                      const timeLabel = formatLocalizedRelativeTime(digest.updatedAt, t);
                      return (
                        <div
                          key={digest.id}
                          data-slot="host-memory-digest-card"
                          className="flex min-w-0 flex-col gap-1.5 rounded-md border border-app-border bg-card px-3 py-2.5 text-xs"
                        >
                          <div className="flex min-w-0 items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-baseline gap-2">
                              <span className="min-w-0 truncate font-medium text-foreground">
                                {digest.sessionTitle ?? t('ai.workspace.tool.memory.recallUntitled')}
                              </span>
                              {timeLabel && (
                                <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                                  {timeLabel}
                                </span>
                              )}
                            </div>
                            <Tooltip>
                              <TooltipTrigger
                                render={(
                                  <Button
                                    type="button"
                                    size="icon-xs"
                                    variant="ghost"
                                    className="-mr-1 shrink-0 text-muted-foreground hover:text-foreground"
                                    aria-label={t('common.delete')}
                                    disabled={busyId === digest.id}
                                    onClick={() => { void handleDeleteDigest(digest); }}
                                  >
                                    <Trash2Icon className="size-3.5" aria-hidden="true" />
                                  </Button>
                                )}
                              />
                              <TooltipContent>{t('common.delete')}</TooltipContent>
                            </Tooltip>
                          </div>
                          <p className="min-w-0 line-clamp-2 wrap-anywhere text-[11px] leading-4 text-muted-foreground">
                            {documentMessageSummary(digest.userRequest)}
                          </p>
                          <p className="min-w-0 wrap-anywhere leading-relaxed text-foreground">
                            {digest.outcomeSummary}
                          </p>
                          {digest.commandsSummary && (
                            <code className="block min-w-0 max-w-full truncate rounded bg-muted/60 px-2 py-1 font-mono text-[11px] text-muted-foreground">
                              {digest.commandsSummary}
                            </code>
                          )}
                        </div>
                      );
                    })}
                    {!digestsLoading && digests.length === 0 && (
                      <div className="my-auto flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-app-border bg-muted/30 px-4 py-8 text-center text-xs text-muted-foreground">
                        <p className="font-medium text-foreground">{t('connection.memory.digestsEmptyTitle')}</p>
                        <p>{t('connection.memory.digestsEmptyDescription')}</p>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                {staleEntries.length > 0 && (
                  <Alert variant="warning" surface="soft" size="sm">
                    <TriangleAlertIcon aria-hidden="true" />
                    <AlertDescription>{t('connection.memory.staleNotice')}</AlertDescription>
                  </Alert>
                )}

                {pendingProposals.length > 0 && (
                  <section className="flex flex-col gap-1.5">
                    <h4 className="text-xs font-medium text-foreground">
                      {t('connection.memory.section.pending', { count: pendingProposals.length })}
                    </h4>
                    {pendingProposals.map((entry) => (
                      <div
                        key={entry.id}
                        className="flex min-w-0 flex-col gap-1.5 rounded-md border border-app-border bg-muted/30 px-3 py-2 text-xs"
                      >
                        <p className="min-w-0 [overflow-wrap:anywhere] text-foreground">{entry.content}</p>
                        {entry.reason && (
                          <p className="min-w-0 [overflow-wrap:anywhere] text-[11px] text-muted-foreground">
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

                {staleEntries.length > 0 && (
                  <section className="flex flex-col gap-1.5">
                    <h4 className="text-xs font-medium text-foreground">
                      {t('connection.memory.section.stale', { count: staleEntries.length })}
                    </h4>
                    {staleEntries.map((entry) => (
                      <div
                        key={entry.id}
                        className="flex min-w-0 items-start justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs"
                      >
                        <p className="min-w-0 flex-1 [overflow-wrap:anywhere] text-foreground">{entry.content}</p>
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

                {pinnedRules.length > 0 && (
                  <section className="flex flex-col gap-1.5">
                    <h4 className="text-xs font-medium text-foreground">
                      {t('connection.memory.section.rules', { count: pinnedRules.length })}
                    </h4>
                    {pinnedRules.map((entry) => (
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

                {observedFacts.length > 0 && (
                  <section className="flex flex-col gap-1.5">
                    <h4 className="text-xs font-medium text-foreground">
                      {t('connection.memory.section.facts', { count: observedFacts.length })}
                    </h4>
                    {observedFacts.map((entry) => {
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
                          data-slot="host-memory-fact-card"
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
                          <p className="min-w-0 wrap-anywhere leading-relaxed text-foreground">
                            {entry.content}
                          </p>
                        </div>
                      ) : (
                        <div
                          key={entry.id}
                          data-slot="host-memory-fact-card"
                          className="flex min-w-0 items-start justify-between gap-2 rounded-md border border-app-border/80 bg-muted/30 px-3 py-2 text-xs"
                        >
                          <p className="min-w-0 flex-1 wrap-anywhere leading-relaxed text-foreground">
                            {entry.content}
                          </p>
                          {actions}
                        </div>
                      );
                    })}
                  </section>
                )}

                {!loading && entries.length === 0 && (
                  <div className="my-auto flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-app-border bg-muted/30 px-4 py-8 text-center text-xs text-muted-foreground">
                    <p className="font-medium text-foreground">{t('connection.memory.emptyTitle')}</p>
                    <p>{t('connection.memory.emptyDescription')}</p>
                  </div>
                )}
                  </>
                )}
              </ScrollAreaContent>
            </ScrollArea>
          </CompactDialogBody>

          <CompactDialogFooter className="flex shrink-0 items-center justify-between gap-2 sm:justify-between">
            <div className="mr-auto">
              {hasAnyEntries && (
                <Button
                  type="button"
                  size="sm"
                  variant="destructiveSoft"
                  disabled={clearing}
                  onClick={() => setClearConfirmOpen(true)}
                >
                  {t('connection.memory.clearAll')}
                </Button>
              )}
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => setOpen(false)}>
              {t('common.close')}
            </Button>
          </CompactDialogFooter>
        </CompactDialogContent>
      </Dialog>

      <ConfirmationDialog
        open={clearConfirmOpen}
        onOpenChange={setClearConfirmOpen}
        title={t('connection.memory.clearConfirmTitle')}
        description={t('connection.memory.clearConfirmDescription')}
        confirmLabel={t('connection.memory.clearAll')}
        confirmVariant="destructive"
        confirmPending={clearing}
        onConfirm={() => { void handleClearAll(); }}
      />
    </>
  );
}
