import React, { useEffect, useRef, useState } from 'react';
import { ShieldQuestionMarkIcon, TriangleAlertIcon } from 'lucide-react';
import { useI18n } from '@/hooks/useI18n';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogMedia,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import {
  CompactAlertDialogBody,
  CompactAlertDialogContent,
  CompactAlertDialogDescription,
  CompactAlertDialogFooter,
  CompactAlertDialogHeader,
  CompactAlertDialogTitle,
} from '@/components/ui/compact-alert-dialog';
import { CopyButton } from '@/components/ui/copy-button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

export interface HostKeyDialogProps {
  open: boolean;
  onClose: () => void;
  host: string;
  port: number;
  fingerprint?: string;
  mismatch: boolean;
  onTrust: () => void | Promise<void>;
}

function parseHostKeyFingerprint(raw: string): { keyType?: string; value: string } {
  const trimmed = raw.trim();
  const match = /^([A-Z0-9_-]+)\s+(SHA256:.+|MD5:.+)$/i.exec(trimmed);
  if (match) {
    return { keyType: match[1].toUpperCase(), value: match[2] };
  }
  return { value: trimmed };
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
  const [snapshot, setSnapshot] = useState({ host, port, fingerprint, mismatch });
  const trustingRef = useRef(false);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const dialogRef = useRef<HTMLDivElement>(null);

  if (
    open
    && (
      snapshot.host !== host
      || snapshot.port !== port
      || snapshot.fingerprint !== fingerprint
      || snapshot.mismatch !== mismatch
    )
  ) {
    setSnapshot({ host, port, fingerprint, mismatch });
  }

  const display = open ? { host, port, fingerprint, mismatch } : snapshot;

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

  const title = display.mismatch
    ? t('dialog.hostKeyMismatch.title')
    : t('dialog.hostKeyUnknown.title');
  const description = display.mismatch
    ? t('dialog.hostKeyMismatch.description')
    : t('dialog.hostKeyUnknown.description');
  const parsedFingerprint = display.fingerprint?.trim()
    ? parseHostKeyFingerprint(display.fingerprint)
    : null;

  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !trustingRef.current) onClose();
      }}
    >
      <CompactAlertDialogContent
        ref={dialogRef}
        className="max-w-md data-[size=default]:sm:max-w-md"
        initialFocus={dialogRef}
      >
        <CompactAlertDialogHeader className="items-start pb-2">
          <AlertDialogMedia
            className={cn(
              "mt-0.5 mb-0 size-8 shrink-0 rounded-lg *:[svg:not([class*='size-'])]:size-4",
              display.mismatch
                ? 'bg-destructive/10 text-destructive ring-1 ring-inset ring-destructive/20'
                : 'bg-muted text-foreground',
            )}
          >
            {display.mismatch ? <TriangleAlertIcon /> : <ShieldQuestionMarkIcon />}
          </AlertDialogMedia>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <CompactAlertDialogTitle>{title}</CompactAlertDialogTitle>
            <CompactAlertDialogDescription className="block min-w-0 max-w-full text-xs leading-5 wrap-anywhere">
              {description}
            </CompactAlertDialogDescription>
          </div>
        </CompactAlertDialogHeader>

        <CompactAlertDialogBody className="pt-1">
          <div
            data-host-key-details
            className={cn(
              'overflow-hidden rounded-lg border',
              display.mismatch
                ? 'border-destructive/25 bg-destructive/[0.04]'
                : 'border-app-border/80 bg-app-surface-muted/45',
            )}
          >
            <div
              className={cn(
                'flex items-baseline justify-between gap-3 px-3 py-2',
                parsedFingerprint && (
                  display.mismatch
                    ? 'border-b border-destructive/15'
                    : 'border-b border-app-border/60'
                ),
              )}
            >
              <span className="shrink-0 text-xs text-muted-foreground">
                {t('common.host')}
              </span>
              <span className="min-w-0 select-text text-right font-mono text-xs font-medium tabular-nums text-foreground wrap-anywhere">
                {display.host}:{display.port}
              </span>
            </div>

            {parsedFingerprint && (
              <div className="flex flex-col gap-1 px-3 pt-2 pb-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="text-xs text-muted-foreground">
                      {t('dialog.hostKey.fingerprint')}
                    </span>
                    {parsedFingerprint.keyType && (
                      <Badge
                        variant={display.mismatch ? 'destructive' : 'outline'}
                        size="sm"
                        className={cn(
                          'font-mono text-[10px]',
                          !display.mismatch && 'border-app-border/80 bg-app-surface text-foreground/80',
                        )}
                      >
                        {parsedFingerprint.keyType}
                      </Badge>
                    )}
                  </div>
                  <CopyButton
                    key={parsedFingerprint.value}
                    text={parsedFingerprint.value}
                    label={t('dialog.hostKey.copyFingerprint')}
                    errorLabel={t('common.copyFailed')}
                    iconOnly
                    size="icon-xs"
                    className="-mr-1.5 shrink-0 text-app-text-soft hover:text-app-text-soft"
                  />
                </div>
                <code className="block select-text font-mono text-xs leading-5 text-foreground wrap-anywhere">
                  {parsedFingerprint.value}
                </code>
              </div>
            )}
          </div>
        </CompactAlertDialogBody>

        <CompactAlertDialogFooter>
          <AlertDialogCancel size="sm" disabled={trusting}>
            {t('common.cancel')}
          </AlertDialogCancel>
          <AlertDialogAction
            variant={display.mismatch ? 'destructive' : 'default'}
            size="sm"
            disabled={trusting}
            aria-busy={trusting}
            onClick={handleTrust}
          >
            {trusting && <Spinner data-icon="inline-start" aria-hidden="true" />}
            {t('dialog.hostKey.trustAndConnect')}
          </AlertDialogAction>
        </CompactAlertDialogFooter>
      </CompactAlertDialogContent>
    </AlertDialog>
  );
};
