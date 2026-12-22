import React from 'react';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/empty-state';
import { useI18n } from '@/hooks/useI18n';

export interface UnsavedChangesDialogProps {
  readonly open: boolean;
  readonly fileNames: readonly string[];
  readonly saving?: boolean;
  readonly onSaveAndClose: () => void;
  readonly onDiscard: () => void;
  readonly onCancel: () => void;
}

export const UnsavedChangesDialog: React.FC<UnsavedChangesDialogProps> = ({
  open,
  fileNames,
  saving = false,
  onSaveAndClose,
  onDiscard,
  onCancel,
}) => {
  const { t } = useI18n();
  const description = fileNames.length === 1
    ? t('editor.unsavedDialog.descriptionSingle', { name: fileNames[0] ?? '' })
    : t('editor.unsavedDialog.descriptionMultiple', { count: fileNames.length });

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) onCancel();
      }}
    >
      <AlertDialogContent data-slot="unsaved-changes-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{t('editor.unsavedDialog.title')}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={onCancel}
          >
            {t('editor.unsavedDialog.cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={saving}
            onClick={onDiscard}
          >
            {t('editor.unsavedDialog.discard')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={saving}
            onClick={onSaveAndClose}
          >
            {saving && <Spinner className="size-3.5" aria-hidden="true" />}
            {t('editor.unsavedDialog.saveAndClose')}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
