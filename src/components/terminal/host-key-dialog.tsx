import React from 'react';
import { ShieldQuestionMarkIcon, TriangleAlertIcon } from 'lucide-react';
import { useI18n } from '@/hooks/useI18n';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';

export interface HostKeyDialogProps {
  open: boolean;
  onClose: () => void;
  host: string;
  port: number;
  fingerprint?: string;
  mismatch: boolean;
  onTrust: () => void;
}

export const HostKeyDialog: React.FC<HostKeyDialogProps> = ({
  open,
  onClose,
  host,
  port,
  fingerprint,
  mismatch,
  onTrust,
}) => {
  const { t } = useI18n();
  const title = mismatch
    ? t('dialog.hostKeyMismatch.title')
    : t('dialog.hostKeyUnknown.title');
  const description = mismatch
    ? t('dialog.hostKeyMismatch.message', { host, port })
    : t('dialog.hostKeyUnknown.message', { host, port });

  return (
    <ConfirmationDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title={title}
      description={description}
      confirmLabel={t('dialog.hostKey.trustAndConnect')}
      confirmVariant={mismatch ? 'destructive' : 'default'}
      media={mismatch ? <TriangleAlertIcon /> : <ShieldQuestionMarkIcon />}
      mediaVariant={mismatch ? 'destructive' : 'default'}
      onConfirm={onTrust}
    >
      {fingerprint && (
        <div className="flex flex-col gap-1">
          <span className="text-[11px] font-medium uppercase tracking-wider text-app-text-soft">
            {t('dialog.hostKey.fingerprint')}
          </span>
          <div className="rounded-md border border-app-border bg-app-surface-muted/50 p-2.5">
            <code className="break-all font-mono text-[11px] leading-relaxed text-app-text">
              {fingerprint}
            </code>
          </div>
        </div>
      )}
    </ConfirmationDialog>
  );
};
