import React from 'react';
import { useI18n } from '@/hooks/useI18n';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog } from '@/components/ui/dialog';
import type { RemoteFileKind } from '@/types';
import { formatPermissionSymbolic } from './utils';
import {
  SftpDialogBody,
  SftpDialogContent,
  SftpDialogFooter,
  SftpDialogHeader,
} from './sftp-dialog-layout';

export interface PromptDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: (value: string) => void;
  title: string;
  description?: string;
  label: string;
  confirmText: string;
  defaultValue?: string;
  selectStemOnFocus?: boolean;
}

function getFileNameStemSelectionEnd(name: string): number {
  const dotIndex = name.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === name.length - 1) return name.length;
  return dotIndex;
}

export const PromptDialog: React.FC<PromptDialogProps> = ({
  open,
  onClose,
  onConfirm,
  title,
  description,
  label,
  confirmText,
  defaultValue = '',
  selectStemOnFocus = false,
}) => {
  const { t } = useI18n();
  const [value, setValue] = React.useState(defaultValue);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const pendingStemSelectRef = React.useRef(false);

  const applyInitialStemSelection = React.useCallback(
    (input: HTMLInputElement | null, currentValue: string) => {
      if (!input || !pendingStemSelectRef.current || !currentValue || currentValue !== defaultValue) {
        return;
      }
      pendingStemSelectRef.current = false;
      const end = getFileNameStemSelectionEnd(currentValue);
      input.setSelectionRange(0, end);
    },
    [defaultValue],
  );

  const handleInputRef = React.useCallback(
    (node: HTMLInputElement | null) => {
      inputRef.current = node;
      if (node && open) {
        applyInitialStemSelection(node, node.value);
      }
    },
    [open, applyInitialStemSelection],
  );

  React.useEffect(() => {
    if (open) {
      setValue(defaultValue);
      pendingStemSelectRef.current = selectStemOnFocus;
    } else {
      pendingStemSelectRef.current = false;
    }
  }, [open, defaultValue, selectStemOnFocus]);

  React.useEffect(() => {
    if (!open) return;
    applyInitialStemSelection(inputRef.current, value);
  }, [open, value, applyInitialStemSelection]);

  const handleConfirm = (): void => {
    if (!value.trim()) return;
    onConfirm(value);
    onClose();
  };

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={(next) => { if (!next) onClose(); }}>
      <SftpDialogContent className="max-w-sm" showCloseButton={false}>
        <SftpDialogHeader title={title} description={description} />
        <SftpDialogBody>
          <div className="flex flex-col gap-2">
            <Label htmlFor="sftp-prompt-input" className="text-xs text-muted-foreground">
              {label}
            </Label>
            <Input
              ref={handleInputRef}
              id="sftp-prompt-input"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') handleConfirm();
              }}
              autoFocus
            />
          </div>
        </SftpDialogBody>
        <SftpDialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" onClick={handleConfirm} disabled={!value.trim()}>
            {confirmText}
          </Button>
        </SftpDialogFooter>
      </SftpDialogContent>
    </Dialog>
  );
};

export interface PermissionsDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: (permissions: number) => void;
  defaultValue?: number;
  targetName?: string;
  targetKind?: RemoteFileKind;
}

function formatEditableOctalPermissions(value: number): string {
  const mode = value & 0o7777;
  return mode.toString(8).padStart(mode > 0o777 ? 4 : 3, '0');
}

const PERMISSION_ROLES = [
  { key: 'owner', labelKey: 'sftp.permissions.owner' as const, shift: 6 },
  { key: 'group', labelKey: 'sftp.permissions.group' as const, shift: 3 },
  { key: 'other', labelKey: 'sftp.permissions.other' as const, shift: 0 },
];

const PERMISSION_BITS = [
  { key: 'read', labelKey: 'sftp.permissions.read' as const, mask: 0o4 },
  { key: 'write', labelKey: 'sftp.permissions.write' as const, mask: 0o2 },
  { key: 'execute', labelKey: 'sftp.permissions.execute' as const, mask: 0o1 },
];

export const PermissionsDialog: React.FC<PermissionsDialogProps> = ({
  open,
  onClose,
  onConfirm,
  defaultValue = 0o644,
  targetName,
  targetKind = 'file',
}) => {
  const { t } = useI18n();
  const [value, setValue] = React.useState(() => formatEditableOctalPermissions(defaultValue));

  React.useEffect(() => {
    if (open) {
      setValue(formatEditableOctalPermissions(defaultValue));
    }
  }, [open, defaultValue]);

  const isValidOctal = /^[0-7]{3,4}$/.test(value.trim());
  const parsedMode = isValidOctal ? parseInt(value.trim(), 8) & 0o7777 : (defaultValue & 0o7777);
  const symbolicPreview = isValidOctal ? formatPermissionSymbolic(parsedMode, targetKind) : '--';

  const toggleBit = (bit: number, checked: boolean): void => {
    const nextMode = checked ? (parsedMode | bit) : (parsedMode & ~bit);
    setValue(formatEditableOctalPermissions(nextMode));
  };

  const handleConfirm = (): void => {
    if (!isValidOctal) return;
    onConfirm(parseInt(value.trim(), 8));
    onClose();
  };

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={(nextOpen: boolean) => { if (!nextOpen) onClose(); }}>
      <SftpDialogContent className="max-w-sm" showCloseButton={false}>
        <SftpDialogHeader title={t('common.permissions')} description={targetName} />
        <SftpDialogBody className="gap-3">
          <div
            data-slot="permissions-matrix"
            className="overflow-hidden rounded-md border border-app-border bg-app-surface-muted/30"
          >
            <div className="grid grid-cols-[minmax(0,1fr)_repeat(3,3.5rem)] items-center border-b border-app-border/60 bg-app-surface-muted/50 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
              <span />
              {PERMISSION_BITS.map((bit) => (
                <span key={bit.key} className="text-center">{t(bit.labelKey)}</span>
              ))}
            </div>
            <div className="divide-y divide-app-border/50">
              {PERMISSION_ROLES.map((role) => (
                <div
                  key={role.key}
                  className="grid grid-cols-[minmax(0,1fr)_repeat(3,3.5rem)] items-center px-3 py-2 text-xs"
                >
                  <span className="truncate text-app-text">{t(role.labelKey)}</span>
                  {PERMISSION_BITS.map((bit) => {
                    const flag = bit.mask << role.shift;
                    const checked = (parsedMode & flag) === flag;
                    const checkboxLabel = `${t(role.labelKey)} ${t(bit.labelKey)}`;
                    return (
                      <div key={bit.key} className="flex justify-center">
                        <Checkbox
                          checked={checked}
                          aria-label={checkboxLabel}
                          onCheckedChange={(nextChecked) => toggleBit(flag, nextChecked === true)}
                        />
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="sftp-permissions-input" className="text-xs text-muted-foreground">
                {t('sftp.permissions.octalLabel')}
              </Label>
              <span
                data-slot="permissions-symbolic"
                aria-label={t('sftp.permissions.preview')}
                className="font-mono text-xs text-app-text-soft"
              >
                {symbolicPreview}
              </span>
            </div>
            <Input
              id="sftp-permissions-input"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              aria-invalid={!isValidOctal}
              className="font-mono"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  handleConfirm();
                }
              }}
              autoFocus
            />
            {!isValidOctal && (
              <p role="alert" className="text-xs text-destructive">
                {t('sftp.permissions.invalidOctal')}
              </p>
            )}
          </div>
        </SftpDialogBody>
        <SftpDialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" onClick={handleConfirm} disabled={!isValidOctal}>
            {t('common.save')}
          </Button>
        </SftpDialogFooter>
      </SftpDialogContent>
    </Dialog>
  );
};
