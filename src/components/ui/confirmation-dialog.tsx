import React from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogMedia,
} from '@/components/ui/alert-dialog';
import {
  CompactAlertDialogBody,
  CompactAlertDialogContent,
  CompactAlertDialogDescription,
  CompactAlertDialogFooter,
  CompactAlertDialogHeader,
  CompactAlertDialogTitle,
} from '@/components/ui/compact-alert-dialog';
import { Spinner } from '@/components/ui/spinner';
import { StableContent } from '@/components/ui/stable-content';
import { useI18n } from '@/hooks/useI18n';
import { cn } from '@/lib/utils';

type ConfirmationDialogMediaVariant = 'default' | 'warning' | 'destructive';

export interface ConfirmationDialogProps {
  textOnlyActions?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description: React.ReactNode;
  confirmLabel: React.ReactNode;
  confirmPendingLabel?: React.ReactNode;
  confirmPendingSizingLabel?: React.ReactNode;
  onConfirm: () => void;
  confirmVariant?: React.ComponentProps<typeof AlertDialogAction>['variant'];
  buttonSize?: React.ComponentProps<typeof AlertDialogAction>['size'];
  confirmDisabled?: boolean;
  confirmPending?: boolean;
  cancelDisabled?: boolean;
  media?: React.ReactNode;
  mediaVariant?: ConfirmationDialogMediaVariant;
  children?: React.ReactNode;
  contentClassName?: string;
  finalFocus?: React.ComponentProps<typeof CompactAlertDialogContent>['finalFocus'];
}

/** Shared compact layout for actions that require an explicit second confirmation. */
export const ConfirmationDialog: React.FC<ConfirmationDialogProps> = ({
  textOnlyActions = false,
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  confirmPendingLabel,
  confirmPendingSizingLabel,
  onConfirm,
  confirmVariant = 'default',
  buttonSize = 'sm',
  confirmDisabled = false,
  confirmPending = false,
  cancelDisabled = false,
  media,
  mediaVariant = 'default',
  children,
  contentClassName,
  finalFocus,
}) => {
  const { t } = useI18n();

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <CompactAlertDialogContent className={contentClassName} finalFocus={finalFocus}>
        <CompactAlertDialogHeader>
          {media && (
            <AlertDialogMedia
              className={cn(
                "mb-0 size-8 shrink-0 rounded-lg *:[svg:not([class*='size-'])]:size-4",
                mediaVariant === 'warning'
                  && 'bg-app-warning/10 text-app-warning ring-1 ring-inset ring-app-warning/20',
                mediaVariant === 'destructive'
                  && 'bg-destructive/10 text-destructive ring-1 ring-inset ring-destructive/20',
              )}
            >
              {media}
            </AlertDialogMedia>
          )}
          <CompactAlertDialogTitle>
            {title}
          </CompactAlertDialogTitle>
        </CompactAlertDialogHeader>
        <CompactAlertDialogBody>
          <CompactAlertDialogDescription className="block min-w-0 max-w-full wrap-anywhere">
            {description}
          </CompactAlertDialogDescription>
          {children}
        </CompactAlertDialogBody>
        <CompactAlertDialogFooter>
          <AlertDialogCancel size={buttonSize} disabled={cancelDisabled || confirmPending}>
            {t('common.cancel')}
          </AlertDialogCancel>
          <AlertDialogAction
            variant={confirmVariant}
            size={buttonSize}
            disabled={confirmDisabled || confirmPending}
            aria-busy={confirmPending}
            onClick={onConfirm}
          >
            {confirmPendingLabel === undefined ? (
              <>
                {confirmPending && !textOnlyActions && <Spinner data-icon="inline-start" aria-hidden="true" />}
                {confirmLabel}
              </>
            ) : (
              <StableContent
                className={cn('place-items-center', confirmPendingSizingLabel !== undefined && 'tabular-nums')}
                active={confirmPending ? 1 : 0}
                variants={[confirmLabel,
                  textOnlyActions ? confirmPendingLabel : (
                    <span className="flex items-center gap-1">
                      <Spinner className={confirmPending ? undefined : 'animate-none'} data-icon="inline-start" aria-hidden="true" />
                      {confirmPendingLabel}
                    </span>
                  ), ...(confirmPendingSizingLabel === undefined ? [] : [confirmPendingSizingLabel]),
                ]}
              />
            )}
          </AlertDialogAction>
        </CompactAlertDialogFooter>
      </CompactAlertDialogContent>
    </AlertDialog>
  );
};
