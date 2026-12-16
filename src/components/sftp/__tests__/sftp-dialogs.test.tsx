import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PermissionsDialog, PromptDialog } from '../sftp-dialogs';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: 'en-US',
  }),
}));

describe('PermissionsDialog', () => {
  const renderDialog = (onConfirm = vi.fn(), onClose = vi.fn()) => {
    render(
      <PermissionsDialog open onClose={onClose} onConfirm={onConfirm} defaultValue={0o644} />,
    );
    return { onConfirm, onClose };
  };

  it('confirms a valid octal value', () => {
    const { onConfirm, onClose } = renderDialog();
    const input = screen.getByRole('textbox');

    fireEvent.change(input, { target: { value: '755' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    expect(onConfirm).toHaveBeenCalledWith(0o755);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('accepts a four-digit octal value', () => {
    const { onConfirm } = renderDialog();
    const input = screen.getByRole('textbox');

    fireEvent.change(input, { target: { value: '0755' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    expect(onConfirm).toHaveBeenCalledWith(0o755);
  });

  it('rejects trailing garbage instead of silently parsing a prefix', () => {
    const { onConfirm, onClose } = renderDialog();
    const input = screen.getByRole('textbox');

    fireEvent.change(input, { target: { value: '755abc' } });

    const saveButton = screen.getByRole('button', { name: 'common.save' });
    expect(saveButton).toBeDisabled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('rejects digits outside the octal range', () => {
    const { onConfirm, onClose } = renderDialog();
    const input = screen.getByRole('textbox');

    fireEvent.change(input, { target: { value: '999' } });

    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('masks POSIX file type bits from st_mode defaults so remote entries open valid', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <PermissionsDialog open onClose={onClose} onConfirm={onConfirm} defaultValue={0o100644} />,
    );

    const input = screen.getByRole('textbox');
    expect(input).toHaveValue('644');
    expect(screen.getByRole('button', { name: 'common.save' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    expect(onConfirm).toHaveBeenCalledWith(0o644);
  });

  it('preserves special permission bits as four octal digits', () => {
    const onConfirm = vi.fn();
    render(
      <PermissionsDialog open onClose={vi.fn()} onConfirm={onConfirm} defaultValue={0o104755} />,
    );

    const input = screen.getByRole('textbox');
    expect(input).toHaveValue('4755');
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    expect(onConfirm).toHaveBeenCalledWith(0o4755);
  });

  it('syncs the 3x3 permission checkbox matrix with octal input and symbolic preview', () => {
    const onConfirm = vi.fn();
    render(
      <PermissionsDialog
        open
        onClose={vi.fn()}
        onConfirm={onConfirm}
        defaultValue={0o644}
        targetName="deploy.sh"
        targetKind="file"
      />,
    );

    expect(screen.getByText('deploy.sh')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="permissions-symbolic"]')).toHaveTextContent('-rw-r--r--');

    const ownerExecute = screen.getByRole('checkbox', { name: 'sftp.permissions.owner sftp.permissions.execute' });
    fireEvent.click(ownerExecute);

    const input = screen.getByRole('textbox');
    expect(input).toHaveValue('744');
    expect(document.querySelector('[data-slot="permissions-symbolic"]')).toHaveTextContent('-rwxr--r--');

    fireEvent.change(input, { target: { value: '999' } });
    expect(screen.getByRole('alert')).toHaveTextContent('sftp.permissions.invalidOctal');
  });

  it('uses compact 12px body-to-footer spacing without stacking vertical padding', () => {
    renderDialog();

    const body = document.querySelector('[data-slot="compact-dialog-body"]');
    const footer = document.querySelector('[data-slot="dialog-footer"]');
    expect(body).toHaveClass('px-4', 'py-3', 'has-[+[data-slot=dialog-footer]]:pb-1');
    expect(footer).toHaveClass('px-4', 'pb-4', 'pt-2');
  });

  it('selects only the filename stem once when PromptDialog opens and preserves edits on re-focus', () => {
    const { rerender } = render(
      <PromptDialog
        open={false}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        title="common.rename"
        label="common.rename"
        confirmText="common.save"
        defaultValue=""
        selectStemOnFocus
      />,
    );

    rerender(
      <PromptDialog
        open
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        title="common.rename"
        label="common.rename"
        confirmText="common.save"
        defaultValue="archive.tar.gz"
        selectStemOnFocus
      />,
    );

    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input).toHaveValue('archive.tar.gz');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('archive.tar'.length);

    input.setSelectionRange(3, 3);
    fireEvent.blur(input);
    fireEvent.focus(input);
    expect(input.selectionStart).toBe(3);
    expect(input.selectionEnd).toBe(3);
  });

  it('ignores backdrop clicks in PromptDialog and PermissionsDialog while still allowing Escape', () => {
    const onPromptClose = vi.fn();
    const { unmount } = render(
      <PromptDialog
        open
        onClose={onPromptClose}
        onConfirm={vi.fn()}
        title="common.rename"
        label="common.rename"
        confirmText="common.save"
        defaultValue="notes.txt"
      />,
    );

    const promptOverlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(promptOverlay).not.toBeNull();
    fireEvent.pointerDown(promptOverlay!);
    fireEvent.mouseDown(promptOverlay!);
    fireEvent.click(promptOverlay!);
    expect(onPromptClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onPromptClose).toHaveBeenCalledTimes(1);
    unmount();

    const onPermissionsClose = vi.fn();
    render(
      <PermissionsDialog
        open
        onClose={onPermissionsClose}
        onConfirm={vi.fn()}
        defaultValue={0o644}
        targetName="notes.txt"
      />,
    );

    const permissionsOverlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(permissionsOverlay).not.toBeNull();
    fireEvent.pointerDown(permissionsOverlay!);
    fireEvent.mouseDown(permissionsOverlay!);
    fireEvent.click(permissionsOverlay!);
    expect(onPermissionsClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onPermissionsClose).toHaveBeenCalledTimes(1);
  });
});
