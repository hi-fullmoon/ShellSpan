import React, { useEffect, useState } from 'react';
import { useI18n } from '@/hooks/useI18n';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { CompactDialogBody, CompactDialogContent, CompactDialogFooter, CompactDialogHeader } from '@/components/ui/compact-dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useKeychainKeyPromptStore } from '@/stores/keychainKeyPromptStore';
import { useKeychainStore } from '@/stores/keychainStore';
import { cn } from '@/lib/utils';

export const KeychainKeyPromptDialog: React.FC = () => {
  const { t } = useI18n();
  const pending = useKeychainKeyPromptStore((state) => state.pending);
  const resolveKey = useKeychainKeyPromptStore((state) => state.resolveKey);
  const { keys: allKeys, initialized, hydrate } = useKeychainStore();
  const keys = allKeys.filter((k) => k.kind === 'keyFile');
  const isEmpty = keys.length === 0;
  const keyItems = keys.map((key) => ({ value: key.id, label: key.label }));
  const [selectedKeyId, setSelectedKeyId] = useState('');
  const [displayRequest, setDisplayRequest] = useState<{ username: string; host: string }>();

  if (
    pending
    && (displayRequest?.username !== pending.request.username || displayRequest?.host !== pending.request.host)
  ) {
    setDisplayRequest({ username: pending.request.username, host: pending.request.host });
  }

  useEffect(() => {
    if (pending) {
      setSelectedKeyId('');
      if (!initialized) {
        void hydrate();
      }
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setSelectedKeyId('');
      setDisplayRequest(undefined);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [pending, initialized, hydrate]);

  const handleCancel = (): void => {
    resolveKey(null);
  };

  const handleConfirm = (): void => {
    if (!selectedKeyId) return;
    resolveKey({ kind: 'key', keyId: selectedKeyId });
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
          setSelectedKeyId('');
          setDisplayRequest(undefined);
        }
      }}
    >
      <CompactDialogContent className="max-w-sm" showCloseButton={false}>
        <CompactDialogHeader
          title={t('dialog.keychainKeyPrompt.title')}
          description={
            displayRequest
              ? t('dialog.keychainKeyPrompt.description', {
                  username: displayRequest.username,
                  host: displayRequest.host,
                })
              : undefined
          }
        />
        <CompactDialogBody>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-2">
              <Label htmlFor="keychain-key-select" className="text-xs text-muted-foreground">
                {t('common.keychainKey')}
              </Label>
              <Select
                items={keyItems}
                value={selectedKeyId || null}
                disabled={isEmpty}
                onValueChange={(next) => setSelectedKeyId(next ?? '')}
              >
                <SelectTrigger
                  id="keychain-key-select"
                  className={cn(
                    'rounded-md',
                    isEmpty && 'bg-muted/50 disabled:opacity-65 data-placeholder:text-muted-foreground dark:bg-muted/30',
                  )}
                >
                  <SelectValue
                    placeholder={t(isEmpty ? 'connection.form.noKeychainKeys' : 'connection.form.selectKeychainKey')}
                  />
                </SelectTrigger>
                <SelectContent>
                  {keyItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CompactDialogBody>
        <CompactDialogFooter>
          <Button variant="outline" size="sm" onClick={handleCancel}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" onClick={handleConfirm} disabled={!selectedKeyId}>
            {t('common.confirm')}
          </Button>
        </CompactDialogFooter>
      </CompactDialogContent>
    </Dialog>
  );
};
