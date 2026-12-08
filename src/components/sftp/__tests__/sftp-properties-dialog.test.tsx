import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SftpPropertiesDialog } from '@/components/sftp/sftp-properties-dialog';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    locale: 'zh-CN',
    t: (key: string) => key,
  }),
}));

describe('SftpPropertiesDialog', () => {
  it('uses a restrained radius for the inner property content', () => {
    render(
      <SftpPropertiesDialog
        entry={{
          name: 'notes.txt',
          path: '/tmp/notes.txt',
          kind: 'file',
          size: 12,
          modifiedAt: 0,
        }}
        open
        onClose={vi.fn()}
      />,
    );

    expect(
      document.querySelector('[data-slot="properties-content"]'),
    ).toHaveClass('rounded-md', 'divide-y');
  });

  it('offers path copy and quick permission editing for remote entries', () => {
    const onClose = vi.fn();
    const onEditPermissions = vi.fn();
    const entry = {
      name: 'nginx.conf',
      path: '/etc/nginx/nginx.conf',
      kind: 'file' as const,
      size: 512,
      modifiedAt: 0,
      permissions: 0o644,
      ownerUid: 0,
      groupGid: 0,
    };

    render(
      <SftpPropertiesDialog
        entry={entry}
        open
        onClose={onClose}
        onEditPermissions={onEditPermissions}
      />,
    );

    const copyPathButton = screen.getByRole('button', { name: 'sftp.contextMenu.copyPath' });
    expect(copyPathButton).toBeInTheDocument();
    expect(copyPathButton).not.toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'sftp.contextMenu.editPermissions' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onEditPermissions).toHaveBeenCalledWith(entry);
  });
});
