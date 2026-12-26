import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { UpdateRestartDialog } from '@/components/update-restart-dialog';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

describe('UpdateRestartDialog', () => {
  it('stays open until the user chooses an update action', () => {
    const onLater = vi.fn();

    render(
      <UpdateRestartDialog
        open
        version="2.1.0"
        hasActiveSessions={false}
        activeTransferCount={0}
        activePortForwardCount={0}
        downloadProgress={100}
        onInstallNow={vi.fn()}
        onLater={onLater}
      />,
    );

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('update.restartDialog.title')).toBeInTheDocument();
    expect(onLater).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'update.restartDialog.later' }));
    expect(onLater).toHaveBeenCalledTimes(1);
  });

  it('shows the number of transfers that an update restart will interrupt', () => {
    render(
      <UpdateRestartDialog
        open
        version="2.1.0"
        hasActiveSessions={false}
        activeTransferCount={2}
        activePortForwardCount={0}
        onInstallNow={vi.fn()}
        onLater={vi.fn()}
      />,
    );

    expect(screen.getByText('update.restartDialog.activeTransferWarning')).toBeInTheDocument();
  });

  it('warns when a restart will stop active port forwards', () => {
    render(
      <UpdateRestartDialog
        open
        version="2.1.0"
        hasActiveSessions={false}
        activeTransferCount={0}
        activePortForwardCount={1}
        onInstallNow={vi.fn()}
        onLater={vi.fn()}
      />,
    );

    expect(screen.getByText('update.restartDialog.activePortForwardWarning')).toBeInTheDocument();
  });

  it('ignores backdrop clicks while still allowing Escape to defer', () => {
    const onLater = vi.fn();

    render(
      <UpdateRestartDialog
        open
        version="2.1.0"
        hasActiveSessions={false}
        activeTransferCount={0}
        activePortForwardCount={0}
        onInstallNow={vi.fn()}
        onLater={onLater}
      />,
    );

    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(onLater).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onLater).toHaveBeenCalledTimes(1);
  });

  it('groups active warnings in one subtle alert with scrollable body and no header/footer dividers', () => {
    render(
      <UpdateRestartDialog
        open
        version="3.11.0"
        hasActiveSessions
        activeTransferCount={2}
        activePortForwardCount={1}
        downloadProgress={72}
        onInstallNow={vi.fn()}
        onLater={vi.fn()}
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveClass('bg-app-surface');
    const header = dialog.querySelector('[data-slot="dialog-header"]');
    const footer = dialog.querySelector('[data-slot="dialog-footer"]');
    const scrollArea = dialog.querySelector('[data-slot="scroll-area"]');
    expect(header?.className).not.toContain('border-b');
    expect(footer?.className).not.toContain('border-t');
    expect(footer?.className).toContain('flex-row');
    footer?.querySelectorAll('button').forEach((btn) => {
      expect(btn).toHaveClass('h-8');
    });
    expect(scrollArea?.className).toContain('flex-1');
    expect(scrollArea?.parentElement?.className).toContain('flex-col');
    const impactAlerts = screen.getAllByTestId('update-restart-impact-alert');
    expect(impactAlerts).toHaveLength(1);
    expect(impactAlerts[0]).toHaveAttribute('data-surface', 'soft');
    expect(impactAlerts[0]).toHaveAttribute('data-size', 'sm');
    expect(impactAlerts[0]?.querySelector(':scope > svg')).toBeNull();
    expect(screen.getByText('update.restartDialog.activeSessionWarning')).toBeInTheDocument();
    expect(screen.getByText('update.restartDialog.activeTransferWarning')).toBeInTheDocument();
    expect(screen.getByText('update.restartDialog.activePortForwardWarning')).toBeInTheDocument();
  });
});
