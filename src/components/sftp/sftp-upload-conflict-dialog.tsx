import React, { useEffect, useState } from 'react';
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { useI18n } from '@/hooks/useI18n';
import { useLastValue } from '@/hooks/useLastValue';
import type { PendingUploadConflict } from '@/hooks/useSftpPaneActions';
import { formatModified, formatSize, kindLabel } from '@/lib/sftp/sftp-utils';
import {
  AlertTriangleIcon,
} from 'lucide-react';
import {
  SftpDialogBody,
  SftpDialogContent,
  SftpDialogFooter,
} from './sftp-dialog-layout';

export type UploadConflictAction = 'overwrite' | 'replace' | 'skip' | 'cancel';

export interface SftpUploadConflictDialogProps {
  conflict?: PendingUploadConflict;
  open: boolean;
  onClose: () => void;
  onResolve: (action: UploadConflictAction, applyToRemaining: boolean) => void;
}

export const SftpUploadConflictDialog: React.FC<SftpUploadConflictDialogProps> = ({
  conflict,
  open,
  onClose,
  onResolve,
}) => {
  const { t, locale } = useI18n();
  const [applyToRemaining, setApplyToRemaining] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const displayConflict = useLastValue(conflict);

  useEffect(() => {
    setSubmitted(false);
  }, [open, conflict]);

  // Only guard the initial mount: once a payload has been seen, the snapshot
  // keeps it alive during the exit animation so the fade-out isn't cut off.
  if (!displayConflict) return null;

  const isDirectory = displayConflict.existingKind === 'directory';
  const sizeText =
    !isDirectory && displayConflict.existingSize !== undefined
      ? formatSize(displayConflict.existingSize)
      : undefined;
  const modifiedText = displayConflict.existingModifiedAt
    ? formatModified(displayConflict.existingModifiedAt, locale)
    : undefined;
  const sourceIsDirectory = displayConflict.sourceKind === 'directory';
  const hasKnownKindMismatch =
    displayConflict.sourceKind !== undefined
    && sourceIsDirectory !== isDirectory;
  const showOverwriteAction = !hasKnownKindMismatch;
  const showReplaceAction = isDirectory || hasKnownKindMismatch;
  const sourceSizeText =
    !sourceIsDirectory && displayConflict.sourceSize !== undefined
      ? formatSize(displayConflict.sourceSize)
      : undefined;
  const sourceModifiedText = displayConflict.sourceModifiedAt
    ? formatModified(displayConflict.sourceModifiedAt, locale)
    : undefined;
  const hasSourceInfo = Boolean(displayConflict.sourceKind || sourceSizeText || sourceModifiedText);
  const freshnessHint =
    displayConflict.sourceModifiedAt && displayConflict.existingModifiedAt
      ? displayConflict.sourceModifiedAt > displayConflict.existingModifiedAt
        ? t('sftp.conflict.newer')
        : displayConflict.sourceModifiedAt < displayConflict.existingModifiedAt
          ? t('sftp.conflict.older')
          : undefined
      : undefined;
  const sizeHint =
    !isDirectory
    && !sourceIsDirectory
    && displayConflict.sourceSize !== undefined
    && displayConflict.existingSize !== undefined
      ? displayConflict.sourceSize > displayConflict.existingSize
        ? t('sftp.conflict.larger')
        : displayConflict.sourceSize < displayConflict.existingSize
          ? t('sftp.conflict.smaller')
          : t('sftp.conflict.sameSize')
      : undefined;

  const handleAction = (action: UploadConflictAction): void => {
    if (!open || submitted) return;
    setSubmitted(true);
    // Do not call onClose here: onResolve may synchronously queue the next
    // conflict, and onClose dismisses the whole batch. The parent closes the
    // dialog by clearing the conflict state once the resolution is handled.
    onResolve(action, applyToRemaining);
    setApplyToRemaining(false);
  };

  return (
    <Dialog
      open={open}
      disablePointerDismissal
      onOpenChange={(next) => {
        if (!next) {
          setApplyToRemaining(false);
          onClose();
        }
      }}
    >
      <SftpDialogContent className="max-w-md" showCloseButton={false}>
        <DialogHeader className="shrink-0 gap-1.5 px-5 pt-5 pb-1 text-left">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <DialogTitle className="flex min-w-0 items-center gap-1 text-sm font-semibold leading-5 text-app-text">
              <AlertTriangleIcon className="size-4 shrink-0 text-app-warning" aria-hidden="true" />
              <span className="truncate">
                {t(isDirectory ? 'sftp.conflict.folderTitle' : 'sftp.conflict.title')}
              </span>
            </DialogTitle>
            {displayConflict.remainingConflicts > 0 && (
              <Badge variant="secondary" size="sm" className="shrink-0 tabular-nums">
                {t('sftp.conflict.remainingBadge', {
                  count: displayConflict.remainingConflicts,
                })}
              </Badge>
            )}
          </div>
          <DialogDescription className="min-w-0 break-words text-xs leading-5 text-app-text-soft">
            {t(isDirectory ? 'sftp.conflict.folderDescription' : 'sftp.conflict.description')}
          </DialogDescription>
        </DialogHeader>

        <SftpDialogBody className="gap-3.5 px-5 pt-3">
          <dl
            data-slot="conflict-details"
            className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 overflow-hidden"
          >
            <dt className="whitespace-nowrap text-xs leading-5 text-app-text-soft">
              {t('sftp.conflict.fieldName')}
            </dt>
            <dd className="min-w-0">
              <span
                className="line-clamp-2 min-w-0 break-words text-[13px] font-medium leading-5 text-app-text [overflow-wrap:anywhere]"
              >
                {displayConflict.targetName}
              </span>
            </dd>

            {displayConflict.destinationPath && (
              <>
                <dt className="whitespace-nowrap text-xs leading-5 text-app-text-soft">
                  {t('sftp.conflict.fieldLocation')}
                </dt>
                <dd
                  data-slot="conflict-destination-path"
                  className="line-clamp-2 min-w-0 break-all font-mono text-xs leading-5 text-app-text-soft"
                >
                  {displayConflict.destinationPath}
                </dd>
              </>
            )}

            {hasSourceInfo && (
              <>
                <dt className="whitespace-nowrap text-xs leading-5 text-app-text-soft">
                  {t('sftp.conflict.fieldSource')}
                </dt>
                <dd
                  data-slot="conflict-source-details"
                  className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs leading-5 text-app-text tabular-nums"
                >
                  {displayConflict.sourceKind && (
                    <span>{kindLabel(displayConflict.sourceKind, t)}</span>
                  )}
                  {sourceSizeText && (
                    <>
                      {displayConflict.sourceKind && <span aria-hidden="true" className="text-app-text-soft/45">·</span>}
                      <span>{sourceSizeText}</span>
                    </>
                  )}
                  {sourceModifiedText && (
                    <>
                      {(displayConflict.sourceKind || sourceSizeText) && <span aria-hidden="true" className="text-app-text-soft/45">·</span>}
                      <span>{sourceModifiedText}</span>
                    </>
                  )}
                  {freshnessHint && (
                    <Badge variant="secondary" size="sm" className="shrink-0">
                      {freshnessHint}
                    </Badge>
                  )}
                  {sizeHint && (
                    <Badge variant="secondary" size="sm" className="shrink-0">
                      {sizeHint}
                    </Badge>
                  )}
                </dd>
              </>
            )}

            <dt className="whitespace-nowrap text-xs leading-5 text-app-text-soft">
              {t('sftp.conflict.fieldDetails')}
            </dt>
            <dd className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-5 text-app-text-soft tabular-nums">
              <span>{kindLabel(displayConflict.existingKind, t)}</span>
              {sizeText && (
                <>
                  <span aria-hidden="true" className="text-app-text-soft/45">·</span>
                  <span>{sizeText}</span>
                </>
              )}
              {modifiedText && (
                <>
                  <span aria-hidden="true" className="text-app-text-soft/45">·</span>
                  <span>{modifiedText}</span>
                </>
              )}
            </dd>
          </dl>

          {displayConflict.remainingConflicts > 0 && (
            <div className="flex min-w-0 items-center gap-2 pt-0.5">
              <Checkbox
                id="apply-to-remaining"
                checked={applyToRemaining}
                onCheckedChange={(checked) => setApplyToRemaining(checked === true)}
              />
              <Label
                htmlFor="apply-to-remaining"
                className="min-w-0 flex-1 cursor-pointer text-xs font-normal leading-4 text-app-text-soft"
              >
                {t('sftp.conflict.applyToRemainingCount', {
                  count: displayConflict.remainingConflicts,
                })}
              </Label>
            </div>
          )}
        </SftpDialogBody>

        <SftpDialogFooter className="px-5 pb-5 pt-2 sm:items-center sm:justify-between">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!open || submitted}
            onClick={() => handleAction('cancel')}
          >
            {t('sftp.conflict.cancel')}
          </Button>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!open || submitted}
              onClick={() => handleAction('skip')}
            >
              {t('sftp.conflict.skip')}
            </Button>
            {showOverwriteAction && (
              <Button
                type="button"
                variant={isDirectory ? 'secondary' : 'destructive'}
                size="sm"
                disabled={!open || submitted}
                onClick={() => handleAction('overwrite')}
              >
                {t(isDirectory ? 'sftp.conflict.mergeOverwrite' : 'sftp.conflict.overwrite')}
              </Button>
            )}
            {showReplaceAction && (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={!open || submitted}
                onClick={() => handleAction('replace')}
              >
                {t('sftp.conflict.replace')}
              </Button>
            )}
          </div>
        </SftpDialogFooter>
      </SftpDialogContent>
    </Dialog>
  );
};
