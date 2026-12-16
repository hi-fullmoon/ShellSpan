import React from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';

type CompactDialogContentProps = React.ComponentProps<typeof DialogContent>;

export const CompactDialogContent: React.FC<CompactDialogContentProps> = ({
  className,
  ...props
}) => (
  <DialogContent
    className={cn(
      'flex max-h-[min(720px,calc(100vh-2rem))] w-[calc(100%-2rem)] min-w-0 flex-col gap-0 overflow-hidden border-app-border bg-app-surface p-0 [&_[data-slot=dialog-close]]:size-8 sm:rounded-lg',
      className,
    )}
    {...props}
  />
);

interface CompactDialogHeaderProps {
  title: React.ReactNode;
  description?: React.ReactNode;
}

export const CompactDialogHeader: React.FC<CompactDialogHeaderProps> = ({
  title,
  description,
}) => (
  <DialogHeader className="shrink-0 gap-1 border-b border-app-border/60 px-4 py-3 pr-11">
    <DialogTitle className="text-sm leading-5">{title}</DialogTitle>
    {description && (
      <DialogDescription className="text-xs leading-5">{description}</DialogDescription>
    )}
  </DialogHeader>
);

export const CompactDialogBody: React.FC<React.ComponentProps<'div'>> = ({
  className,
  ...props
}) => (
  <div
    data-slot="compact-dialog-body"
    className={cn(
      'flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto overscroll-contain px-4 py-3 has-[+[data-slot=dialog-footer]]:pb-1',
      className,
    )}
    {...props}
  />
);

export const CompactDialogFooter: React.FC<React.ComponentProps<typeof DialogFooter>> = (
  { className, ...props },
) => (
  <DialogFooter
    className={cn(
      'mx-0 mb-0 min-w-0 shrink-0 flex-wrap rounded-none px-4 pb-4 pt-2',
      className,
    )}
    {...props}
  />
);

interface CompactPromptDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: (value: string) => void;
  title: React.ReactNode;
  label: string;
  confirmText: string;
  cancelText: string;
  defaultValue?: string;
}

export const CompactPromptDialog: React.FC<CompactPromptDialogProps> = ({
  open,
  onClose,
  onConfirm,
  title,
  label,
  confirmText,
  cancelText,
  defaultValue = '',
}) => {
  const [value, setValue] = React.useState(defaultValue);
  const inputId = React.useId();

  React.useEffect(() => {
    if (open) setValue(defaultValue);
  }, [open, defaultValue]);

  const handleConfirm = (): void => {
    if (!value.trim()) return;
    onConfirm(value);
    onClose();
  };

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={(next) => { if (!next) onClose(); }}>
      <CompactDialogContent className="max-w-sm" showCloseButton={false}>
        <CompactDialogHeader title={title} />
        <CompactDialogBody>
          <div className="flex flex-col gap-2">
            <Label htmlFor={inputId} className="text-xs text-muted-foreground">
              {label}
            </Label>
            <Input
              id={inputId}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') handleConfirm();
              }}
              autoFocus
            />
          </div>
        </CompactDialogBody>
        <CompactDialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            {cancelText}
          </Button>
          <Button size="sm" onClick={handleConfirm} disabled={!value.trim()}>
            {confirmText}
          </Button>
        </CompactDialogFooter>
      </CompactDialogContent>
    </Dialog>
  );
};
