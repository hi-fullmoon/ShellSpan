import React from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Separator } from '@/components/ui/separator';
import type { SettingsTarget } from '@/types';
import { cn } from '@/lib/utils';

interface SettingRowProps {
  children?: React.ReactNode;
  className?: string;
  controlId?: string;
  description: React.ReactNode;
  descriptionId?: string;
  label: React.ReactNode;
  labelId?: string;
  targetId?: SettingsTarget;
}

export const SettingRow: React.FC<SettingRowProps> = ({
  children,
  className,
  controlId,
  description,
  descriptionId,
  label,
  labelId,
  targetId,
}) => (
  <Field
    data-settings-target={targetId}
    className={cn(
      'min-h-14 gap-2 px-4 py-3 @min-[32rem]:flex-row @min-[32rem]:items-center @min-[32rem]:justify-between @min-[32rem]:gap-5',
      className,
    )}
  >
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <FieldLabel id={labelId} htmlFor={controlId} className="text-sm font-medium text-foreground">
        {label}
      </FieldLabel>
      {description && (
        <FieldDescription id={descriptionId}>
          {description}
        </FieldDescription>
      )}
    </div>
    {children && (
      <div
        data-slot="setting-control"
        className="flex min-h-8 w-full items-center justify-start @min-[32rem]:w-auto @min-[32rem]:shrink-0 @min-[32rem]:justify-end"
      >
        {children}
      </div>
    )}
  </Field>
);

interface SettingsGroupProps {
  action?: React.ReactNode;
  children: React.ReactNode;
  description?: React.ReactNode;
  descriptionId?: string;
  targetId?: SettingsTarget;
  title?: React.ReactNode;
  titleId?: string;
}

export const SettingsGroup: React.FC<SettingsGroupProps> = ({
  action,
  children,
  description,
  descriptionId,
  targetId,
  title,
  titleId,
}) => {
  const rows = React.Children.toArray(children).filter((child) => (
    child !== null && child !== undefined && typeof child !== 'boolean'
  ));

  return (
    <section
      aria-labelledby={titleId}
      data-settings-target={targetId}
      data-slot="settings-group"
      className="flex min-w-0 flex-col gap-2"
    >
      {(title || action || description) && (
        <div className="flex min-w-0 flex-col gap-1 px-1">
          {(title || action) && (
            <div data-slot="settings-group-header" className="flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
              {title && (
                <h3 id={titleId} className="min-w-0 flex-1 text-sm font-medium break-words text-foreground">
                  {title}
                </h3>
              )}
              {action && <div className="ml-auto shrink-0">{action}</div>}
            </div>
          )}
          {description && (
            <p id={descriptionId} className="text-xs leading-relaxed text-muted-foreground">
              {description}
            </p>
          )}
        </div>
      )}
      <Card size="sm" radius="compact" variant="outline" className="gap-0 py-0">
        <CardContent className="px-0">
          <FieldGroup className="gap-0">
            {rows.map((row, index) => (
              <React.Fragment key={index}>
                {index > 0 && <Separator className="mx-4 data-horizontal:w-auto" />}
                {row}
              </React.Fragment>
            ))}
          </FieldGroup>
        </CardContent>
      </Card>
    </section>
  );
};
