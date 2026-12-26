import React, { useEffect, useState } from 'react';
import { useI18n } from '@/hooks/useI18n';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { CompactDialogBody, CompactDialogContent, CompactDialogFooter, CompactDialogHeader } from '@/components/ui/compact-dialog';
import { usePasswordPromptStore } from '@/stores/passwordPromptStore';

export const CredentialPromptDialog: React.FC = () => {
  const { t } = useI18n();
  const pending = usePasswordPromptStore((state) => state.pending);
  const resolvePassword = usePasswordPromptStore((state) => state.resolvePassword);
  const [password, setPassword] = useState('');
  const [displayRequest, setDisplayRequest] = useState<{ username: string; host: string }>();

  if (
    pending
    && (displayRequest?.username !== pending.request.username || displayRequest?.host !== pending.request.host)
  ) {
    setDisplayRequest({ username: pending.request.username, host: pending.request.host });
  }

  useEffect(() => {
    if (pending) {
      setPassword('');
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setPassword('');
      setDisplayRequest(undefined);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [pending]);

  const handleCancel = (): void => {
    resolvePassword(null);
  };

  const handleConfirm = (): void => {
    if (!password) return;
    resolvePassword({ password });
  };

  return (
    <Dialog
      open={!!pending}
      disablePointerDismissal
      onOpenChange={(next) => {
        if (!next) handleCancel();
      }}
      onOpenChangeComplete={(next) => {
        if (!next && !pending) {
          setPassword('');
          setDisplayRequest(undefined);
        }
      }}
    >
      <CompactDialogContent className="max-w-sm" showCloseButton={false}>
        <CompactDialogHeader
          title={t('dialog.credentialPrompt.title')}
          description={
            displayRequest
              ? t('dialog.credentialPrompt.description', {
                  username: displayRequest.username,
                  host: displayRequest.host,
                })
              : undefined
          }
        />
        <CompactDialogBody>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-2">
              <Label htmlFor="credential-password" className="text-xs text-muted-foreground">
                {t('common.password')}
              </Label>
              <Input
                id="credential-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleConfirm();
                }}
                autoFocus
              />
            </div>
          </div>
        </CompactDialogBody>
        <CompactDialogFooter>
          <Button variant="outline" size="sm" onClick={handleCancel}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" onClick={handleConfirm} disabled={!password}>
            {t('common.connect')}
          </Button>
        </CompactDialogFooter>
      </CompactDialogContent>
    </Dialog>
  );
};
