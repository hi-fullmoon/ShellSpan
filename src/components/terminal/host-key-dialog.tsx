import React, { useEffect, useRef, useState } from 'react';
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
  onTrust: () => void | Promise<void>;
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
  const [trusting, setTrusting] = useState(false);
  const trustingRef = useRef(false);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    requestIdRef.current += 1;
    trustingRef.current = false;
    setTrusting(false);
  }, [open, host, port, fingerprint, mismatch]);

  const handleTrust = (): void => {
    if (trustingRef.current) return;
    const result = onTrust();
    if (result && typeof result.then === 'function') {
      const requestId = ++requestIdRef.current;
      trustingRef.current = true;
      setTrusting(true);
      const finish = (): void => {
        if (!mountedRef.current || requestIdRef.current !== requestId) return;
        trustingRef.current = false;
        setTrusting(false);
      };
      void result.then(finish, finish);
    }
  };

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
        if (!nextOpen && !trustingRef.current) onClose();
      }}
      title={title}
      description={description}
      confirmLabel={t('dialog.hostKey.trustAndConnect')}
      confirmPending={trusting}
      confirmVariant={mismatch ? 'destructive' : 'default'}
      media={mismatch ? <TriangleAlertIcon /> : <ShieldQuestionMarkIcon />}
      mediaVariant={mismatch ? 'destructive' : 'default'}
      onConfirm={handleTrust}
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
