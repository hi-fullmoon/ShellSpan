import { useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon, CircleAlertIcon, TriangleAlertIcon } from 'lucide-react';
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
import { formatDisplayLocalPath, stripWindowsVerbatimPath } from '@/lib/path-utils';
import type { AgentSessionRewindPreview } from '@/types/agent-session';

function displayRewindFilePath(targetPath: string, targetKind: string): string {
  if (targetKind === 'local') {
    return formatDisplayLocalPath(targetPath);
  }
  return stripWindowsVerbatimPath(targetPath);
}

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

  const fileChanges = preview?.fileChanges ?? [];
  const hasFileChanges = fileChanges.length > 0;
  const hasFileConflicts = fileChanges.some((item) => item.hasConflict);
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
        className={
          hasFileChanges
            ? 'flex max-h-[min(85vh,600px)] w-[min(92vw,520px)] max-w-none flex-col gap-0 overflow-hidden p-0'
            : 'flex max-h-[min(85vh,560px)] w-[min(92vw,480px)] max-w-none flex-col gap-0 overflow-hidden p-0'
        }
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
                <Alert variant="destructiveSubtle" surface="soft" size="sm">
                  <CircleAlertIcon aria-hidden="true" />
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

                  {hasFileChanges && (
                    <section
                      className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/30 p-3"
                      data-testid="ai-rewind-file-changes"
                    >
                      <div className="text-xs font-medium text-foreground">
                        {t('ai.workspace.rewind.filesTitle', { count: fileChanges.length })}
                      </div>
                      <ul className="flex flex-col gap-1.5 text-xs">
                        {fileChanges.map((item) => (
                          <li
                            key={`${item.targetKind}:${item.targetPath}`}
                            className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 rounded-md border border-border/60 bg-background/80 px-2.5 py-1.5"
                          >
                            <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                              {displayRewindFilePath(item.targetPath, item.targetKind)}
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              <Badge variant="outline" size="sm">
                                {t(
                                  item.targetKind === 'remote'
                                    ? 'ai.workspace.rewind.fileTargetRemote'
                                    : 'ai.workspace.rewind.fileTargetLocal',
                                )}
                              </Badge>
                              {!item.originalExists && (
                                <Badge variant="secondary" size="sm">
                                  {t('ai.workspace.rewind.fileCreatedBadge')}
                                </Badge>
                              )}
                              {item.editCount > 1 && (
                                <Badge variant="secondary" size="sm">
                                  {t('ai.workspace.rewind.fileEditCount', { count: item.editCount })}
                                </Badge>
                              )}
                              {item.hasConflict && (
                                <Badge variant="destructive" size="sm">
                                  {t('ai.workspace.rewind.fileConflictBadge')}
                                </Badge>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                      {hasFileConflicts && (
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {t('ai.workspace.rewind.filesConflictHint')}
                        </p>
                      )}
                    </section>
                  )}

                  {hasSideEffects && (
                    <Alert
                      variant="destructiveSubtle"
                      surface="soft"
                      size="sm"
                      className="py-2"
                      data-testid="ai-rewind-side-effects-alert"
                    >
                      <TriangleAlertIcon aria-hidden="true" />
                      <AlertTitle>
                        {t('ai.workspace.rewind.sideEffectsTitle', { count: sideEffects.length })}
                      </AlertTitle>
                      <AlertDescription>
                        {t('ai.workspace.rewind.sideEffectsDescription')}
                      </AlertDescription>
                      <Collapsible
                        open={detailsOpen}
                        onOpenChange={setDetailsOpen}
                        className="col-span-full mt-1.5 min-w-0"
                      >
                        <CollapsibleTrigger
                          render={(
                            <button
                              type="button"
                              className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-foreground/85 outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring/60"
                            />
                          )}
                        >
                          {detailsOpen
                            ? <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden="true" />
                            : <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden="true" />}
                          <span>{t('ai.workspace.rewind.sideEffectsToggle', { count: sideEffects.length })}</span>
                        </CollapsibleTrigger>
                        <CollapsibleContent>
                          <div className="pt-2 pb-0.5">
                            <ul className="divide-y divide-border/60 overflow-hidden rounded-md border border-border/60 bg-card text-xs text-muted-foreground select-text">
                              {sideEffects.map((item) => (
                                <li
                                  key={item.callId}
                                  className="flex min-w-0 flex-col gap-1 px-2.5 py-2"
                                >
                                  <span className="line-clamp-2 font-mono text-[11px] leading-4 text-foreground wrap-anywhere">
                                    {item.summary}
                                  </span>
                                  {(item.targetLabel || item.summary !== item.toolName) && (
                                    <div className="flex min-w-0 items-center justify-between gap-2 text-[11px] leading-4 text-muted-foreground">
                                      <span className="min-w-0 truncate font-mono">{item.toolName}</span>
                                      {item.targetLabel && (
                                        <Badge variant="outline" size="sm" className="max-w-40 font-normal">
                                          <span className="min-w-0 truncate">{item.targetLabel}</span>
                                        </Badge>
                                      )}
                                    </div>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </div>
                        </CollapsibleContent>
                      </Collapsible>
                    </Alert>
                  )}
                </>
              )}
            </div>
          </ScrollArea>
        </div>

        <DialogFooter className="shrink-0 justify-end gap-2 px-5 pt-3 pb-5">
          <Button
            type="button"
            variant="outline"
            size="sm"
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
                size="sm"
                disabled={loading || submitting || Boolean(error) || !preview}
                onClick={() => onConfirm(false)}
              >
                {submitting && <Spinner aria-hidden="true" />}
                <span>{t('ai.workspace.rewind.confirmConversationOnly')}</span>
              </Button>
              <Button
                type="button"
                size="sm"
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
              size="sm"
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
