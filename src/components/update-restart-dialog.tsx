import React from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Progress, ProgressLabel } from '@/components/ui/progress';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useI18n } from '@/hooks/useI18n';

interface UpdateRestartDialogProps {
  open: boolean;
  version: string;
  hasActiveSessions: boolean;
  activeTransferCount: number;
  activePortForwardCount: number;
  downloadProgress?: number;
  onInstallNow: () => void;
  onLater: () => void;
}

export const UpdateRestartDialog: React.FC<UpdateRestartDialogProps> = ({
  open,
  version,
  hasActiveSessions,
  activeTransferCount,
  activePortForwardCount,
  downloadProgress,
  onInstallNow,
  onLater,
}) => {
  const { t } = useI18n();
  const clampedProgress = typeof downloadProgress === 'number'
    ? Math.max(0, Math.min(100, Math.round(downloadProgress)))
    : null;
  const warnings = [
    hasActiveSessions ? { key: 'session', text: t('update.restartDialog.activeSessionWarning') } : null,
    activeTransferCount > 0 ? { key: 'transfer', text: t('update.restartDialog.activeTransferWarning', { count: activeTransferCount }) } : null,
    activePortForwardCount > 0 ? { key: 'portForward', text: t('update.restartDialog.activePortForwardWarning', { count: activePortForwardCount }) } : null,
  ].filter((item): item is { key: string; text: string } => item !== null);
  const hasBody = clampedProgress !== null || warnings.length > 0;

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={(next) => { if (!next) onLater(); }}>
      <DialogContent
        className="flex max-h-[min(85vh,480px)] w-[min(92vw,448px)] max-w-none flex-col gap-0 overflow-hidden p-0"
        showCloseButton={false}
      >
        <DialogHeader className="shrink-0 gap-1 px-4 pt-4 pb-2">
          <DialogTitle className="text-sm leading-5">{t('update.restartDialog.title')}</DialogTitle>
          <DialogDescription className="text-xs leading-5">
            {t('update.restartDialog.description', { version })}
          </DialogDescription>
        </DialogHeader>

        {hasBody && (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1">
              <div className="flex flex-col gap-2.5 px-4 pt-1 pb-1">
                {clampedProgress !== null && (
                  <Progress
                    value={clampedProgress}
                    className="gap-1.5 rounded-lg border border-app-border/80 bg-app-surface-muted/45 px-3 py-2.5"
                  >
                    <ProgressLabel className="text-xs font-normal text-muted-foreground tabular-nums">
                      {t('update.progress', { progress: clampedProgress })}
                    </ProgressLabel>
                  </Progress>
                )}

                {warnings.length > 0 && (
                  <Alert
                    variant="destructiveSubtle"
                    surface="soft"
                    size="sm"
                    data-testid="update-restart-impact-alert"
                    className="flex flex-col gap-1.5 px-3 py-2.5"
                  >
                    <div className="flex items-center gap-1">
                      <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                      <AlertTitle className="text-xs leading-4 font-medium text-foreground">
                        {t('update.restartDialog.impactTitle')}
                      </AlertTitle>
                    </div>
                    <AlertDescription>
                      <ul className="flex flex-col gap-1 pl-4 text-xs leading-5 list-disc marker:text-muted-foreground/60">
                        {warnings.map((item) => (
                          <li key={item.key}>{item.text}</li>
                        ))}
                      </ul>
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            </ScrollArea>
          </div>
        )}

        <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end gap-2 px-4 pt-3 pb-4">
          <Button variant="outline" size="sm" onClick={onLater}>
            {t('update.restartDialog.later')}
          </Button>
          <Button size="sm" onClick={onInstallNow}>
            {t('update.restartDialog.installNow')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
