import { useCallback, useEffect, useMemo, useState } from 'react';
import { Trash2Icon } from 'lucide-react';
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import {
  invokeClearAgentMemories,
  invokeCreateAgentMemory,
  invokeDecideAgentMemoryProposal,
  invokeDeleteAgentMemory,
  invokeListAgentMemories,
} from '@/lib/ipc/tauri';
import { notifyAgentMemoryUpdated } from '@/components/ai/workspace/ai-memory-tool-card';
import type { AgentMemoryEntry } from '@/types/agent-memory';

export function AiMemoryDialog({
  onOpenChange,
}: {
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const { error: showError, success: showSuccess } = useToast();
  const [entries, setEntries] = useState<AgentMemoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState('');
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const list = await invokeListAgentMemories({ scope: 'user' });
      setEntries(list);
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [showError]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const { pending, active } = useMemo(() => {
    const nextPending: AgentMemoryEntry[] = [];
    const nextActive: AgentMemoryEntry[] = [];
    for (const entry of entries) {
      if (entry.status === 'proposed') {
        nextPending.push(entry);
      } else if (entry.status === 'active') {
        nextActive.push(entry);
      }
    }
    return { pending: nextPending, active: nextActive };
  }, [entries]);

  const handleAdd = async (event: React.FormEvent) => {
    event.preventDefault();
    const content = draft.trim();
    if (!content || adding) return;
    setAdding(true);
    try {
      await invokeCreateAgentMemory({
        scope: 'user',
        kind: 'preference',
        content,
        pinned: true,
      });
      setDraft('');
      notifyAgentMemoryUpdated();
      await refresh();
      showSuccess(t('settings.ai.memory.added'));
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setAdding(false);
    }
  };

  const handleDecide = async (entry: AgentMemoryEntry, action: 'save' | 'dismiss') => {
    if (busyId) return;
    setBusyId(entry.id);
    try {
      await invokeDecideAgentMemoryProposal({ id: entry.id, action });
      notifyAgentMemoryUpdated();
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
      notifyAgentMemoryUpdated();
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const handleClear = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      await invokeClearAgentMemories({ scope: 'user' });
      setClearOpen(false);
      notifyAgentMemoryUpdated();
      await refresh();
      showSuccess(t('settings.ai.memory.cleared'));
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setClearing(false);
    }
  };

  return (
    <>
      <Dialog open onOpenChange={onOpenChange} disablePointerDismissal>
        <CompactDialogContent className="flex h-[min(560px,calc(100vh-5rem))] max-h-[min(560px,calc(100vh-5rem))] flex-col sm:max-w-xl">
          <CompactDialogHeader
            title={t('settings.ai.memory.dialogTitle')}
            description={t('settings.ai.memory.dialogDescription')}
          />

          <CompactDialogBody className="flex min-h-0 min-w-0 flex-1 flex-col gap-2.5 overflow-hidden px-0">
            <form onSubmit={(event) => { void handleAdd(event); }} className="-my-1 flex shrink-0 items-center gap-2 px-4 py-1">
              <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={t('settings.ai.memory.addPlaceholder')}
                maxLength={240}
                disabled={adding}
                className="h-8 min-w-0 flex-1 text-xs"
              />
              <Button type="submit" size="sm" disabled={adding || !draft.trim()}>
                {t('settings.ai.memory.add')}
              </Button>
            </form>

            <ScrollArea size="default" className="min-h-0 min-w-0 flex-1">
              <ScrollAreaContent className="flex min-h-full w-full min-w-0 select-text flex-col gap-3 px-4 pb-1">
                {pending.length > 0 && (
                  <section className="flex flex-col gap-1.5">
                    <h4 className="text-xs font-medium text-foreground">
                      {t('connection.memory.section.pending', { count: pending.length })}
                    </h4>
                    {pending.map((entry) => (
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
                            onClick={() => { void handleDecide(entry, 'dismiss'); }}
                          >
                            {t('ai.memory.action.dismiss')}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="soft"
                            disabled={busyId === entry.id}
                            onClick={() => { void handleDecide(entry, 'save'); }}
                          >
                            {t('ai.memory.action.save')}
                          </Button>
                        </div>
                      </div>
                    ))}
                  </section>
                )}

                {active.length > 0 && (
                  <section className="flex flex-col gap-1.5">
                    <div className="flex items-center gap-1.5">
                      <h4 className="text-xs font-medium text-foreground">
                        {t('settings.ai.memory.activeSection', { count: active.length })}
                      </h4>
                      <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                        {t('ai.memory.scope.user')}
                      </Badge>
                    </div>
                    {active.map((entry) => (
                      <div
                        key={entry.id}
                        className="flex min-w-0 items-start justify-between gap-2 rounded-md border border-app-border bg-card px-3 py-2 text-xs"
                      >
                        <p className="min-w-0 flex-1 [overflow-wrap:anywhere] text-foreground">{entry.content}</p>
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

                {!loading && entries.length === 0 && (
                  <div className="my-auto flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-app-border bg-muted/30 px-4 py-8 text-center text-xs text-muted-foreground">
                    <p className="font-medium text-foreground">{t('settings.ai.memory.emptyTitle')}</p>
                    <p>{t('settings.ai.memory.emptyDescription')}</p>
                  </div>
                )}
              </ScrollAreaContent>
            </ScrollArea>
          </CompactDialogBody>

          <CompactDialogFooter className="flex shrink-0 items-center justify-between gap-2 sm:justify-between">
            <div className="mr-auto">
              {entries.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="destructiveSoft"
                  disabled={clearing}
                  onClick={() => setClearOpen(true)}
                >
                  {t('settings.ai.memory.clearAll')}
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
        title={t('settings.ai.memory.clearConfirmTitle')}
        description={t('settings.ai.memory.clearConfirmDescription')}
        confirmLabel={t('settings.ai.memory.clearAll')}
        confirmVariant="destructive"
        confirmPending={clearing}
        onConfirm={() => { void handleClear(); }}
      />
    </>
  );
}
