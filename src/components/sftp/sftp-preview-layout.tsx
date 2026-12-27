import type { ComponentProps, ReactNode } from 'react';
import { CircleAlertIcon, FileWarningIcon } from 'lucide-react';
import { EmptyState } from '@/components/ui/empty-state';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { Table } from '@/components/ui/table';
import { cn } from '@/lib/utils';

export const sftpPreviewContentClassName = 'min-h-0 flex-1';
export const sftpPreviewToolbarToggleActiveClassName = 'bg-primary/12 text-primary hover:bg-primary/18 hover:text-primary';

const sftpPreviewScrollbarClassName = [
  // Base UI clamps thumb size to 16px, which feels tiny on multi-thousand-line files.
  // Adding 8px track padding + 4px thumb margin (padding = 2 * margin keeps Base UI's
  // track-click formula centered) and extending the visual ::before pill by 10px on each
  // end raises the minimum visual thumb length to 36px while keeping 2px track insets.
  '[&>[data-slot=scroll-area-scrollbar][data-orientation=vertical]]:py-2',
  '[&>[data-slot=scroll-area-scrollbar][data-orientation=horizontal]]:px-2',
  '[&>[data-slot=scroll-area-scrollbar][data-orientation=vertical]>[data-slot=scroll-area-thumb]]:my-1',
  '[&>[data-slot=scroll-area-scrollbar][data-orientation=horizontal]>[data-slot=scroll-area-thumb]]:mx-1',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:bg-transparent',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:hover:bg-transparent',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:active:bg-transparent',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:before:content-[""]',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:before:absolute',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:before:rounded-full',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:before:transition-colors',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:before:duration-150',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:before:ease-out',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:motion-reduce:before:transition-none',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:before:bg-app-scrollbar-thumb',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:hover:before:bg-app-scrollbar-thumb-hover',
  '[&>[data-slot=scroll-area-scrollbar]>[data-slot=scroll-area-thumb]]:active:before:bg-app-scrollbar-thumb-active',
  '[&>[data-slot=scroll-area-scrollbar][data-orientation=vertical]>[data-slot=scroll-area-thumb]]:before:inset-x-0',
  '[&>[data-slot=scroll-area-scrollbar][data-orientation=vertical]>[data-slot=scroll-area-thumb]]:before:-inset-y-2.5',
  '[&>[data-slot=scroll-area-scrollbar][data-orientation=horizontal]>[data-slot=scroll-area-thumb]]:before:inset-y-0',
  '[&>[data-slot=scroll-area-scrollbar][data-orientation=horizontal]>[data-slot=scroll-area-thumb]]:before:-inset-x-2.5',
].join(' ');

export function SftpPreviewScrollArea({ className, size = 'default', ...props }: ComponentProps<typeof ScrollArea>) {
  return (
    <ScrollArea
      className={cn(sftpPreviewContentClassName, size === 'default' && sftpPreviewScrollbarClassName, className)}
      size={size}
      {...props}
    />
  );
}

export function SftpPreviewToolbar({
  children,
  size = 'default',
  wrap = false,
}: {
  children: ReactNode;
  size?: 'default' | 'sm';
  wrap?: boolean;
}) {
  return (
    <div data-slot="sftp-preview-toolbar" className="shrink-0 bg-app-bg">
      <div className={cn(
        'flex min-w-0 items-center justify-between px-3 text-xs text-muted-foreground',
        wrap ? 'flex-wrap gap-x-2 gap-y-1 py-1 @min-sm/preview:gap-x-3' : 'gap-3',
        size === 'sm' ? 'min-h-8' : 'min-h-9',
      )}>
        {children}
      </div>
      <Separator className="border-app-border/65" />
    </div>
  );
}

export function SftpPreviewPage({ className, ...props }: ComponentProps<'article'>) {
  return (
    <div className="px-4 pt-2 pb-4 @min-xl/preview:px-8 @min-xl/preview:pb-8">
      <article
        data-slot="sftp-preview-page"
        className={cn('mx-auto flex max-w-3xl min-w-0 flex-col rounded-lg bg-app-surface p-5 shadow-card ring-1 ring-app-border/60 ring-inset @min-xl/preview:p-10', className)}
        {...props}
      />
    </div>
  );
}

export function SftpPreviewTable({ className, ...props }: ComponentProps<typeof Table>) {
  return (
    <Table
      data-slot="sftp-preview-table"
      containerClassName="overflow-visible"
      className={cn(
        'text-xs [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-10 [&_thead]:bg-app-bg [&_th]:h-8 [&_th]:px-3 [&_td]:px-3 [&_td]:py-1.5 [&_tr]:border-app-border/60',
        className,
      )}
      {...props}
    />
  );
}

export function SftpPreviewNotice({
  title,
  description,
  actions,
  variant = 'default',
}: {
  title: string;
  description: string;
  actions?: ReactNode;
  variant?: 'default' | 'error';
}) {
  const isError = variant === 'error';
  return (
    <SftpPreviewScrollArea>
      <div
        data-slot="sftp-preview-notice"
        data-variant={variant}
        role={isError ? 'alert' : undefined}
        className="flex min-h-full items-center justify-center"
      >
        <EmptyState
          title={title}
          description={description}
          icon={isError ? (
            <CircleAlertIcon className="size-6 text-destructive" aria-hidden="true" />
          ) : (
            <FileWarningIcon className="size-6" aria-hidden="true" />
          )}
          className={cn(
            'min-w-0 max-w-full [&_[data-slot=empty-state-description]]:w-full [&_[data-slot=empty-state-description]]:wrap-anywhere',
            isError && '[&_[data-slot=empty-state-icon]]:bg-destructive/10',
          )}
          action={actions ? (
            <div data-slot="sftp-preview-notice-actions" className="flex flex-wrap items-center justify-center gap-2">
              {actions}
            </div>
          ) : undefined}
        />
      </div>
    </SftpPreviewScrollArea>
  );
}
