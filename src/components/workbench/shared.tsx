import React from 'react';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';

/** Minimum width that keeps management-card content and actions comfortable. */
export const MANAGEMENT_CARD_MIN_WIDTH = '22rem';

const workbenchTimestampFormatters = new Map<string, Intl.DateTimeFormat>();

function getWorkbenchTimestampFormatter(locale: string): Intl.DateTimeFormat {
  const key = locale || 'en-US';
  let formatter = workbenchTimestampFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(key, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    if (workbenchTimestampFormatters.size >= 16) {
      const oldest = workbenchTimestampFormatters.keys().next();
      if (!oldest.done) workbenchTimestampFormatters.delete(oldest.value);
    }
    workbenchTimestampFormatters.set(key, formatter);
  }
  return formatter;
}

export function formatWorkbenchTimestamp(
  timestampMs?: number | null,
  locale = 'en-US',
): string | null {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return null;
  }
  return getWorkbenchTimestampFormatter(locale).format(new Date(timestampMs));
}

interface FormRowProps {
  label: string;
  error?: string;
  children: React.ReactNode;
  className?: string;
  controlId?: string;
}

export const FormRow: React.FC<FormRowProps> = ({ label, error, children, className, controlId }) => {
  return (
    <Field data-invalid={Boolean(error)} className={className}>
      <FieldLabel htmlFor={controlId}>{label}</FieldLabel>
      {children}
      <FieldError id={controlId && error ? `${controlId}-error` : undefined}>{error}</FieldError>
    </Field>
  );
};
