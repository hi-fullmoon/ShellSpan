import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HostKeyDialog } from '../host-key-dialog';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe('HostKeyDialog', () => {
  it('uses destructive alertdialog styling when a host key mismatch is detected', () => {
    const onTrust = vi.fn();
    render(
      <HostKeyDialog
        open
        onClose={vi.fn()}
        host="prod.example.com"
        port={22}
        fingerprint="SHA256:abc123"
        mismatch
        onTrust={onTrust}
      />,
    );

    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveClass('max-w-md', 'data-[size=default]:sm:max-w-md');
    expect(dialog.querySelector('[data-slot="alert-dialog-media"]')).toHaveClass('text-destructive');
    const details = dialog.querySelector('[data-host-key-details]');
    expect(details?.tagName).toBe('DL');
    expect(details).toHaveClass(
      'grid',
      'grid-cols-[auto_minmax(0,1fr)]',
      'border-app-border/80',
      'bg-app-surface-muted/45',
    );
    expect(details).not.toHaveClass('bg-destructive/[0.04]');
    expect(details?.querySelectorAll('dt')).toHaveLength(2);
    expect(details?.querySelectorAll('dd')).toHaveLength(2);
    const trustButton = screen.getByRole('button', { name: 'dialog.hostKey.trustAndConnect' });
    expect(trustButton).toHaveClass('bg-destructive', 'h-8');
    expect(screen.getByText('prod.example.com:22')).toBeInTheDocument();
    expect(screen.getByText('SHA256:abc123')).toBeInTheDocument();

    fireEvent.click(trustButton);
    expect(onTrust).toHaveBeenCalledOnce();
  });

  it('uses default alertdialog confirmation styling for unknown first-time hosts', () => {
    render(
      <HostKeyDialog
        open
        onClose={vi.fn()}
        host="staging.example.com"
        port={22}
        mismatch={false}
        onTrust={vi.fn()}
      />,
    );

    const trustButton = screen.getByRole('button', { name: 'dialog.hostKey.trustAndConnect' });
    expect(trustButton).not.toHaveClass('bg-destructive');
    expect(trustButton).toHaveClass('h-8');
    expect(screen.getByText('staging.example.com:22')).toBeInTheDocument();
  });

  it('separates key algorithm badge from SHA256 digest, supports copying, and focuses the dialog instead of the tooltip copy button', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    render(
      <HostKeyDialog
        open
        onClose={vi.fn()}
        host="175.178.66.45"
        port={22}
        fingerprint="ECDSA SHA256:t9X5SmQA8bJe7C7pq/BpPMBZ7li9SJpqTdE5XvXictY"
        mismatch={false}
        onTrust={vi.fn()}
      />,
    );

    expect(screen.getByText('ECDSA')).toBeInTheDocument();
    expect(screen.getByText('SHA256:t9X5SmQA8bJe7C7pq/BpPMBZ7li9SJpqTdE5XvXictY')).toBeInTheDocument();
    const copyButton = screen.getByRole('button', { name: 'dialog.hostKey.copyFingerprint' });
    await waitFor(() => {
      expect(screen.getByRole('alertdialog')).toHaveFocus();
    });
    expect(copyButton).not.toHaveFocus();
    expect(copyButton).toHaveClass('size-6');

    await act(async () => {
      fireEvent.click(copyButton);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      'SHA256:t9X5SmQA8bJe7C7pq/BpPMBZ7li9SJpqTdE5XvXictY',
    );
  });

  it('locks actions while trusting is in flight and re-enables after failure', async () => {
    let settleTrust!: () => void;
    const onClose = vi.fn();
    const onTrust = vi.fn(() => new Promise<void>((resolve) => {
      settleTrust = resolve;
    }));

    render(
      <HostKeyDialog
        open
        onClose={onClose}
        host="175.178.66.45"
        port={22}
        fingerprint="ECDSA SHA256:test"
        mismatch={false}
        onTrust={onTrust}
      />,
    );

    const trustButton = screen.getByRole('button', { name: 'dialog.hostKey.trustAndConnect' });
    const cancelButton = screen.getByRole('button', { name: 'common.cancel' });

    fireEvent.click(trustButton);
    fireEvent.click(trustButton);
    fireEvent.click(trustButton);

    expect(onTrust).toHaveBeenCalledOnce();
    expect(trustButton).toBeDisabled();
    expect(trustButton).toHaveAttribute('aria-busy', 'true');
    expect(trustButton.querySelector('[data-slot="spinner"]')).toBeInTheDocument();
    expect(cancelButton).toBeDisabled();

    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      settleTrust();
      await Promise.resolve();
    });

    expect(trustButton).not.toBeDisabled();
    expect(trustButton).toHaveAttribute('aria-busy', 'false');
    expect(cancelButton).not.toBeDisabled();

    fireEvent.click(trustButton);
    expect(onTrust).toHaveBeenCalledTimes(2);
  });
});
