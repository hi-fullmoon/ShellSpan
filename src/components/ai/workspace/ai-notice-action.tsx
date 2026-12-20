import type { ComponentProps } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export function AiNoticeAction({ className, ...props }: Omit<ComponentProps<typeof Button>, 'variant' | 'size'>) {
  return <Button type="button" variant="plain" size="xs" data-ai-notice-action=""
    className={cn(
      'relative m-0 h-4 border-0 p-0 text-[11px] leading-4 underline-offset-4 before:absolute before:-inset-y-1 before:inset-x-0 before:content-[""] hover:underline focus-visible:underline',
      className,
    )}
    {...props} />;
}
