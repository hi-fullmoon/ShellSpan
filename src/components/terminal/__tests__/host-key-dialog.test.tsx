import { act, fireEvent, render, screen } from '@testing-library/react';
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
    expect(dialog.querySelector('[data-slot="alert-dialog-media"]')).toHaveClass('text-destructive');
    const trustButton = screen.getByRole('button', { name: 'dialog.hostKey.trustAndConnect' });
    expect(trustButton).toHaveClass('bg-destructive');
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
