import { fireEvent, render, screen } from '@testing-library/react';
import { TriangleAlertIcon } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe('ConfirmationDialog', () => {
  it('provides the shared compact confirmation layout and action semantics', () => {
    const onConfirm = vi.fn();

    render(
      <ConfirmationDialog
        open
        onOpenChange={vi.fn()}
        title="Confirm action"
        description="This action needs confirmation."
        confirmLabel="Continue"
        confirmVariant="destructive"
        media={<TriangleAlertIcon />}
        mediaVariant="destructive"
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole('alertdialog');
    const header = dialog.querySelector('[data-slot="alert-dialog-header"]');
    const scrollArea = dialog.querySelector('[data-slot="scroll-area"]');
    const confirmButton = screen.getByRole('button', { name: 'Continue' });
    const cancelButton = screen.getByRole('button', { name: 'common.cancel' });

    expect(dialog).toHaveClass('max-w-sm', 'gap-0', 'overflow-hidden', 'p-0');
    expect(header).toHaveClass(
      'flex',
      'flex-row',
      'items-center',
      'gap-3',
      'px-4',
      'pt-4',
      'pb-1.5',
      'text-left',
    );
    expect(header).not.toHaveClass(
      'border-b',
      'has-data-[slot=alert-dialog-media]:gap-x-4',
      'sm:group-data-[size=default]/alert-dialog-content:place-items-start',
    );
    expect(scrollArea).toHaveClass(
      '[&_[data-slot=scroll-area-viewport]]:max-h-[inherit]',
      'has-[+[data-slot=alert-dialog-footer]]:[&_[data-slot=compact-alert-dialog-body]]:pb-1',
    );
    expect(dialog.querySelector('[data-slot="alert-dialog-footer"]')).toHaveClass('px-4', 'pb-4', 'pt-2');
    expect(screen.getByRole('heading', { name: 'Confirm action' })).toHaveClass(
      'flex-1',
      'text-sm',
      'leading-5',
    );
    expect(screen.getByRole('heading', { name: 'Confirm action' })).not.toHaveClass('self-center');
    expect(confirmButton).toHaveClass('bg-destructive', 'h-8');
    expect(cancelButton).toHaveClass('h-8');
    expect(dialog.querySelector('[data-slot="alert-dialog-media"]')).toHaveClass(
      'size-8',
      'shrink-0',
      'rounded-lg',
      'bg-destructive/10',
      'text-destructive',
      'ring-destructive/20',
    );
    const description = dialog.querySelector('[data-slot="alert-dialog-description"]');
    expect(description).toHaveClass('wrap-anywhere', 'text-muted-foreground');
    expect(description).not.toHaveClass('text-app-text');
    expect(description).not.toHaveClass('break-all');
    expect(description).not.toHaveClass('text-balance');
    expect(description).not.toHaveClass('md:text-pretty');
    expect(description).not.toHaveClass('text-pretty');

    fireEvent.click(confirmButton);
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('renders supplemental confirmation details in the shared body', () => {
    render(
      <ConfirmationDialog
        open
        onOpenChange={vi.fn()}
        title="Authorize"
        description="Review the requested scope."
        confirmLabel="Allow"
        onConfirm={vi.fn()}
      >
        <div data-testid="confirmation-details">Scope details</div>
      </ConfirmationDialog>,
    );

    expect(screen.getByTestId('confirmation-details')).toBeInTheDocument();
  });

  it('supports extra-small actions for compact settings flows', () => {
    render(
      <ConfirmationDialog
        open
        onOpenChange={vi.fn()}
        title="Confirm setting"
        description="This setting needs confirmation."
        confirmLabel="Continue"
        buttonSize="xs"
        onConfirm={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Continue' })).toHaveClass('h-6');
    expect(screen.getByRole('button', { name: 'common.cancel' })).toHaveClass('h-6');
  });

  it('shows and locks the shared pending confirmation state', () => {
    const onConfirm = vi.fn();

    render(
      <ConfirmationDialog
        open
        onOpenChange={vi.fn()}
        title="Confirm action"
        description="This action is starting."
        confirmLabel="Starting"
        confirmPending
        onConfirm={onConfirm}
      />,
    );

    const confirmButton = screen.getByRole('button', { name: 'Starting' });
    expect(confirmButton).toBeDisabled();
    expect(confirmButton).toHaveAttribute('aria-busy', 'true');
    expect(confirmButton.querySelector('[data-slot="spinner"]')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common.cancel' })).toBeDisabled();

    fireEvent.click(confirmButton);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('centers idle and pending labels inside stable confirmation actions', () => {
    render(
      <ConfirmationDialog
        open
        onOpenChange={vi.fn()}
        title="Authorize"
        description="Review the requested scope."
        confirmLabel="Allow once"
        confirmPendingLabel="Preparing"
        confirmPending={false}
        onConfirm={vi.fn()}
      />,
    );

    const confirmButton = screen.getByRole('button', { name: 'Allow once' });
    const stableGrid = confirmButton.firstElementChild;
    const pendingContent = confirmButton.querySelector('[data-slot="spinner"]')?.parentElement;

    expect(stableGrid).toHaveClass('grid', 'place-items-center');
    expect(pendingContent).toHaveClass('flex', 'items-center', 'gap-1');
    expect(pendingContent).not.toHaveClass('inline-flex');
  });
});
