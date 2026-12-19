import { useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { useI18n } from '@/hooks/useI18n';
import type { AgentSessionRewindPreview } from '@/types/agent-session';

export interface AiSessionRewindDialogProps {
  readonly open: boolean;
  readonly loading: boolean;
  readonly submitting: boolean;
  readonly error: string | null;
  readonly preview: AgentSessionRewindPreview | null;
  readonly hasCurrentDraft: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: (rollbackFiles: boolean) => void;
}

export function AiSessionRewindDialog({
  open,
  loading,
  submitting,
  error,
  preview,
  hasCurrentDraft,
  onCancel,
  onConfirm,
}: AiSessionRewindDialogProps): React.ReactNode {
  const { t } = useI18n();
  const [detailsOpen, setDetailsOpen] = useState(false);

  const hasFileChanges = Boolean(preview && preview.fileChanges.length > 0);
  const sideEffects = preview?.unrevertedSideEffects ?? [];
  const hasSideEffects = sideEffects.length > 0;
  const hasSubagents = Boolean(preview && preview.activeSubagentCount > 0);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          setDetailsOpen(false);
          onCancel();
        }
      }}
    >
      <DialogContent
        className="flex max-h-[min(85vh,560px)] w-[min(92vw,480px)] max-w-none flex-col gap-0 overflow-hidden p-0"
        showCloseButton={!submitting}
        data-testid="ai-session-rewind-dialog"
      >
        <DialogHeader className="shrink-0 px-5 pt-5 pb-3">
          <DialogTitle>{t('ai.workspace.rewind.title')}</DialogTitle>
          <DialogDescription>
            {t('ai.workspace.rewind.description')}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1">
            <div className="flex flex-col gap-2 px-5 pb-3">
              {loading && (
                <div className="flex items-center gap-1 py-4 text-sm text-muted-foreground" role="status">
                  <Spinner aria-hidden="true" />
                  <span>{t('ai.workspace.rewind.loading')}</span>
                </div>
              )}

              {!loading && error && (
                <Alert variant="destructiveSubtle">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              {!loading && !error && preview && (
                <>
                  <p className="text-sm text-foreground">
                    {t('ai.workspace.rewind.summary', {
                      turns: Math.max(1, preview.removedTurnCount),
                      messages: preview.removedUserMessageCount,
                    })}
                  </p>

                  {(preview.crossesCompaction || hasCurrentDraft || hasSubagents) && (
                    <ul className="flex flex-col gap-1.5 rounded-lg bg-muted/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                      {preview.crossesCompaction && (
                        <li>{t('ai.workspace.rewind.crossesCompaction')}</li>
                      )}
                      {hasCurrentDraft && (
                        <li>{t('ai.workspace.rewind.draftReplaceNotice')}</li>
                      )}
                      {hasSubagents && (
                        <li>{t('ai.workspace.rewind.subagentsNotice', { count: preview.activeSubagentCount })}</li>
                      )}
                    </ul>
                  )}

                  {hasSideEffects && (
                    <Alert variant="destructiveSubtle" data-testid="ai-rewind-side-effects-alert">
                      <AlertTitle>
                        {t('ai.workspace.rewind.sideEffectsTitle', { count: sideEffects.length })}
                      </AlertTitle>
                      <AlertDescription className="flex flex-col gap-2">
                        <span>{t('ai.workspace.rewind.sideEffectsDescription')}</span>
                        <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen}>
                          <CollapsibleTrigger
                            render={(
                              <button
                                type="button"
                                className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-foreground/85 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                              />
                            )}
                          >
                            {detailsOpen
                              ? <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden="true" />
                              : <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden="true" />}
                            <span>{t('ai.workspace.rewind.sideEffectsToggle', { count: sideEffects.length })}</span>
                          </CollapsibleTrigger>
                          <CollapsibleContent>
                            <ul className="mt-2 flex flex-col gap-1.5 text-xs text-muted-foreground">
                              {sideEffects.map((item) => (
                                <li
                                  key={item.callId}
                                  className="flex min-w-0 flex-col gap-0.5 rounded-md border border-border/60 bg-background/80 px-2.5 py-1.5"
                                >
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate font-mono text-foreground">{item.toolName}</span>
                                    {item.targetLabel && (
                                      <Badge variant="outline" className="max-w-36 truncate text-[10px]">
                                        {item.targetLabel}
                                      </Badge>
                                    )}
                                  </div>
                                  <span className="wrap-break-word">{item.summary}</span>
                                </li>
                              ))}
                            </ul>
                          </CollapsibleContent>
                        </Collapsible>
                      </AlertDescription>
                    </Alert>
                  )}
                </>
              )}
            </div>
          </ScrollArea>
        </div>

        <DialogFooter className="shrink-0 justify-end gap-2 px-5 pt-2 pb-5">
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={() => {
              setDetailsOpen(false);
              onCancel();
            }}
          >
            {t('ai.workspace.rewind.cancel')}
          </Button>
          {hasFileChanges ? (
            <>
              <Button
                type="button"
                variant="secondary"
                disabled={loading || submitting || Boolean(error) || !preview}
                onClick={() => onConfirm(false)}
              >
                {submitting && <Spinner aria-hidden="true" />}
                <span>{t('ai.workspace.rewind.confirmConversationOnly')}</span>
              </Button>
              <Button
                type="button"
                disabled={loading || submitting || Boolean(error) || !preview}
                onClick={() => onConfirm(true)}
              >
                {submitting && <Spinner aria-hidden="true" />}
                <span>{t('ai.workspace.rewind.confirmWithFiles')}</span>
              </Button>
            </>
          ) : (
            <Button
              type="button"
              disabled={loading || submitting || Boolean(error) || !preview}
              onClick={() => onConfirm(false)}
            >
              {submitting && <Spinner aria-hidden="true" />}
              <span>{t('ai.workspace.rewind.confirm')}</span>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
