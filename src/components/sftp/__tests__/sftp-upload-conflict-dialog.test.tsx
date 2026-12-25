import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SftpUploadConflictDialog } from '../sftp-upload-conflict-dialog';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    locale: 'en-US',
    t: (key: string, values?: Record<string, string | number>) => {
      if (key === 'sftp.conflict.remainingBadge') {
        return `+${values?.count} more`;
      }
      if (key === 'sftp.conflict.applyToRemainingCount') {
        return `Apply to remaining (${values?.count})`;
      }
      return key;
    },
  }),
}));

describe('SftpUploadConflictDialog', () => {
  it('constrains long file names without widening the dialog or duplicating the name', () => {
    const targetName = `.zcompdump-${'very-long-file-name-'.repeat(8)}.zwc`;

    render(
      <SftpUploadConflictDialog
        open
        conflict={{
          localPath: `/tmp/${targetName}`,
          targetName,
          existingKind: 'file',
          remainingConflicts: 0,
          existingSize: 2048,
          destinationPath: '/srv/app/releases/current',
        }}
        onClose={vi.fn()}
        onResolve={vi.fn()}
      />,
    );

    const popup = document.body.querySelector('[data-slot="dialog-content"]');
    expect(popup).toHaveClass('w-[calc(100%-2rem)]', 'min-w-0', 'max-w-md');

    expect(screen.getByText('sftp.conflict.title')).toBeInTheDocument();
    expect(screen.getByText('sftp.conflict.description')).toHaveClass(
      'min-w-0',
      'break-words',
    );

    const fileNames = screen.getAllByText(targetName);
    expect(fileNames).toHaveLength(1);
    const fileName = fileNames[0]!;
    expect(fileName).toHaveClass('line-clamp-2', 'min-w-0', 'break-words');
    expect(fileName).not.toHaveAttribute('title');
    expect(fileName.parentElement).toHaveClass('min-w-0');
    expect(document.body.querySelector('[data-slot="dialog-content"] [title]')).toBeNull();

    const details = document.body.querySelector('[data-slot="conflict-details"]');
    expect(details).toHaveClass('min-w-0', 'overflow-hidden');

    expect(screen.getByText('sftp.conflict.fieldName')).toBeInTheDocument();
    expect(screen.getByText('sftp.conflict.fieldLocation')).toBeInTheDocument();
    expect(screen.getByText('sftp.conflict.fieldDetails')).toBeInTheDocument();
    expect(screen.getByText('sftp.kind.file')).toBeInTheDocument();
    expect(screen.getByText('2.0 KB')).toBeInTheDocument();
    expect(screen.getByText('/srv/app/releases/current')).toHaveClass('line-clamp-2', 'break-all');

    const footer = document.body.querySelector('[data-slot="dialog-footer"]');
    expect(footer).not.toHaveClass('border-t');
    expect(
      screen.queryByRole('button', { name: 'sftp.conflict.replace' }),
    ).not.toBeInTheDocument();
  });

  it('offers directory-specific copy and replace action for directory conflicts', () => {
    const onResolve = vi.fn();
    render(
      <SftpUploadConflictDialog
        open
        conflict={{
          localPath: '/tmp/assets',
          targetName: 'assets',
          existingKind: 'directory',
          remainingConflicts: 0,
          existingSize: 4096,
        }}
        onClose={vi.fn()}
        onResolve={onResolve}
      />,
    );

    expect(screen.getByText('sftp.conflict.folderTitle')).toBeInTheDocument();
    expect(screen.getByText('sftp.conflict.folderDescription')).toBeInTheDocument();
    expect(screen.queryByText('4.0 KB')).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: 'sftp.conflict.replace' }),
    );

    expect(onResolve).toHaveBeenCalledWith('replace', false);
  });

  it('shows remaining conflict count and passes applyToRemaining when checked', () => {
    const onResolve = vi.fn();
    render(
      <SftpUploadConflictDialog
        open
        conflict={{
          localPath: '/tmp/report.docx',
          targetName: 'report.docx',
          existingKind: 'file',
          remainingConflicts: 3,
        }}
        onClose={vi.fn()}
        onResolve={onResolve}
      />,
    );

    expect(screen.getByText('+3 more')).toBeInTheDocument();

    const checkbox = screen.getByRole('checkbox', {
      name: 'Apply to remaining (3)',
    });
    fireEvent.click(checkbox);
    fireEvent.click(
      screen.getByRole('button', { name: 'sftp.conflict.skip' }),
    );

    expect(onResolve).toHaveBeenCalledWith('skip', true);
  });

  it('shows source vs existing comparison badges when source metadata is provided', () => {
    render(
      <SftpUploadConflictDialog
        open
        conflict={{
          localPath: '/tmp/app.tar.gz',
          targetName: 'app.tar.gz',
          existingKind: 'file',
          existingSize: 1024,
          existingModifiedAt: 1_700_000_000,
          sourceKind: 'file',
          sourceSize: 4096,
          sourceModifiedAt: 1_700_010_000,
          remainingConflicts: 0,
          destinationPath: '/srv/releases',
        }}
        onClose={vi.fn()}
        onResolve={vi.fn()}
      />,
    );

    expect(screen.getByText('sftp.conflict.fieldSource')).toBeInTheDocument();
    expect(screen.getByText('4.0 KB')).toBeInTheDocument();
    expect(screen.getByText('sftp.conflict.newer')).toBeInTheDocument();
    expect(screen.getByText('sftp.conflict.larger')).toBeInTheDocument();
  });

  it('ignores backdrop clicks while still allowing Escape to dismiss', () => {
    const onClose = vi.fn();
    render(
      <SftpUploadConflictDialog
        open
        conflict={{
          localPath: '/tmp/todo-api',
          targetName: 'todo-api',
          existingKind: 'directory',
          remainingConflicts: 0,
        }}
        onClose={onClose}
        onResolve={vi.fn()}
      />,
    );

    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows Replace instead of Overwrite when source and target kinds mismatch (directory vs file)', () => {
    const onResolve = vi.fn();
    render(
      <SftpUploadConflictDialog
        open
        conflict={{
          localPath: '/tmp/app',
          targetName: 'app',
          sourceKind: 'directory',
          existingKind: 'file',
          remainingConflicts: 0,
        }}
        onClose={vi.fn()}
        onResolve={onResolve}
      />,
    );

    expect(screen.queryByRole('button', { name: 'sftp.conflict.overwrite' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'sftp.conflict.mergeOverwrite' })).not.toBeInTheDocument();
    const replaceButton = screen.getByRole('button', { name: 'sftp.conflict.replace' });
    fireEvent.click(replaceButton);
    // Double-click must not re-invoke onResolve for the same conflict snapshot.
    fireEvent.click(replaceButton);
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith('replace', false);
  });

  it('hides Merge & Overwrite when a file conflicts with an existing directory', () => {
    render(
      <SftpUploadConflictDialog
        open
        conflict={{
          localPath: '/tmp/app',
          targetName: 'app',
          sourceKind: 'file',
          existingKind: 'directory',
          remainingConflicts: 0,
        }}
        onClose={vi.fn()}
        onResolve={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: 'sftp.conflict.mergeOverwrite' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'sftp.conflict.replace' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'sftp.conflict.skip' })).toBeInTheDocument();
  });
});
