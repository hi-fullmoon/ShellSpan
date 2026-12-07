import { fireEvent, render, screen } from '@testing-library/react';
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
});
