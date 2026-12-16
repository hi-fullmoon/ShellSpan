import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ConnectionImportDialog } from '../connection-import-dialog';
import { getWorkbenchTagToneClass } from '../workbench-view-mode';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

const candidates = [
  {
    id: 'existing',
    source: 'openssh' as const,
    name: 'Existing',
    host: 'existing.test',
    port: 22,
    username: 'deploy',
    authMethod: 'password' as const,
    warnings: [],
    conflict: true,
  },
  {
    id: 'new',
    source: 'openssh' as const,
    name: 'New',
    host: 'new.test',
    port: 22,
    username: 'deploy',
    authMethod: 'password' as const,
    warnings: [],
    conflict: false,
  },
];

describe('ConnectionImportDialog', () => {
  it('skips conflicts by default and imports only the explicit selection', async () => {
    const onImport = vi.fn(async () => undefined);
    render(
      <ConnectionImportDialog
        open={true}
        candidates={candidates}
        importing={false}
        onClose={() => {}}
        onImport={onImport}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: /Existing/ })).not.toBeChecked();
      expect(screen.getByRole('checkbox', { name: /New/ })).toBeChecked();
    });

    fireEvent.click(screen.getByRole('button', {
      name: 'workbench.connections.importSelected',
    }));

    expect(onImport).toHaveBeenCalledWith(['new']);

    const sourceBadges = screen.getAllByText('openssh').map((el) => el.closest('[data-slot="badge"]'));
    expect(sourceBadges).toHaveLength(2);
    for (const badge of sourceBadges) {
      expect(badge).toHaveAttribute('data-variant', 'secondary');
      expect(badge).toHaveClass('border-transparent', ...getWorkbenchTagToneClass('openssh').split(' '));
    }
  });

  it('ignores backdrop clicks while still allowing Escape to close when not importing', () => {
    const onClose = vi.fn();
    render(
      <ConnectionImportDialog
        open={true}
        candidates={candidates}
        importing={false}
        onClose={onClose}
        onImport={vi.fn(async () => undefined)}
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
});
