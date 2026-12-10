import { fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { useToastStore } from '@/stores/toastStore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnownHostEntry } from '@/types';
import { KnownHostsPanel } from '../known-hosts-panel';
import { formatWorkbenchTimestamp } from '../shared';
import {
  WORKBENCH_TABLE_SORT_STORAGE_KEYS,
  WORKBENCH_VIEW_STORAGE_KEYS,
  readWorkbenchTableSort,
  readWorkbenchViewMode,
  saveWorkbenchTableSort,
  saveWorkbenchViewMode,
} from '../workbench-view-mode';

const DEFAULT_HOSTS: KnownHostEntry[] = [
  {
    host: 'prod.example.com',
    port: 22,
    keyType: 'ED25519',
    fingerprint: 'SHA256:fingerprint',
  },
];

const { loadHosts, removeHost, storeState } = vi.hoisted(() => ({
  loadHosts: vi.fn().mockResolvedValue(undefined),
  removeHost: vi.fn().mockResolvedValue(undefined),
  storeState: {
    hosts: [] as KnownHostEntry[],
  },
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    locale: 'en-US',
    t: (key: string, vars?: Record<string, string | number>) => (
      key === 'workbench.knownHosts.trustedAt' && vars?.time ? `${key}:${vars.time}` : key
    ),
  }),
}));

vi.mock('@/stores/knownHostsStore', () => ({
  useKnownHostsStore: () => ({
    hosts: storeState.hosts,
    loading: false,
    error: undefined,
    loadHosts,
    removeHost,
  }),
}));

describe('KnownHostsPanel', () => {
  beforeEach(() => {
    storeState.hosts = [...DEFAULT_HOSTS];
    saveWorkbenchViewMode(WORKBENCH_VIEW_STORAGE_KEYS.knownHosts, 'card');
    saveWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.knownHosts, null);
  });

  it('confirms fingerprint copying on the button without a success toast', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    useToastStore.setState({ toasts: [] });
    render(<KnownHostsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'workbench.knownHosts.copyFingerprint' }));
    const copied = await screen.findByRole('button', { name: 'common.copied' });
    expect(copied.querySelector('.lucide-check')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('SHA256:fingerprint');
    expect(useToastStore.getState().toasts).toHaveLength(0);
    await waitFor(() => expect(copied).toHaveAccessibleName('workbench.knownHosts.copyFingerprint'), { timeout: 2_000 });
  });

  it('provides labeled search and refresh actions in the header', () => {
    render(<KnownHostsPanel />);

    const header = screen.getByRole('banner');
    expect(within(header).getByRole('button', { name: 'common.refresh' }))
      .toHaveTextContent('common.refresh');
    const search = within(header).getByRole('textbox', {
      name: 'workbench.knownHosts.searchPlaceholder',
    });
    expect(search.parentElement).toHaveAttribute('data-slot', 'input-group');
  });

  it('spaces known-host cards with the compact grid gap', () => {
    const { container } = render(<KnownHostsPanel />);

    const grid = container.querySelector('.grid') as HTMLElement;
    expect(grid).toHaveStyle({ gap: '0.75rem' });
    expect(screen.getByRole('button', { name: 'common.delete' })).not.toHaveClass('opacity-0');
  });

  it('uses the compact file-manager delete confirmation style', () => {
    render(<KnownHostsPanel />);

    fireEvent.click(screen.getByLabelText('common.delete'));

    const dialog = screen.getByRole('alertdialog');
    const deleteButton = screen.getByRole('button', { name: 'common.delete' });
    const cancelButton = screen.getByRole('button', { name: 'common.cancel' });
    expect(dialog).toHaveClass('gap-0', 'overflow-hidden', 'p-0');
    expect(deleteButton).toHaveClass('bg-destructive', 'h-8');
    expect(deleteButton.querySelector('svg')).toBeNull();
    expect(cancelButton.querySelector('svg')).toBeNull();
    expect(
      screen.getByText('workbench.knownHosts.removeTitle'),
    ).toBeInTheDocument();
  });

  it('switches to table view, renders host fingerprints, and persists the preference locally', () => {
    const { unmount } = render(<KnownHostsPanel />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.view.table' }));
    expect(readWorkbenchViewMode(WORKBENCH_VIEW_STORAGE_KEYS.knownHosts)).toBe('table');

    const table = screen.getByRole('table', { name: 'workbench.knownHosts.title' });
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByText('prod.example.com:22')).toBeInTheDocument();
    expect(within(table).getAllByText('SHA256:fingerprint').length).toBeGreaterThanOrEqual(1);

    unmount();
    render(<KnownHostsPanel />);
    expect(screen.getByRole('table', { name: 'workbench.knownHosts.title' })).toBeInTheDocument();
  });

  it('keeps table fingerprint copy buttons next to the fingerprint text instead of stretching to the column edge', () => {
    saveWorkbenchViewMode(WORKBENCH_VIEW_STORAGE_KEYS.knownHosts, 'table');
    render(<KnownHostsPanel />);

    const table = screen.getByRole('table', { name: 'workbench.knownHosts.title' });
    const fingerprints = within(table).getAllByText('SHA256:fingerprint');
    expect(fingerprints).toHaveLength(2);
    for (const fingerprint of fingerprints) {
      expect(fingerprint).toHaveClass('min-w-0', 'truncate');
      expect(fingerprint).not.toHaveClass('flex-1');
    }
  });

  it('displays trustedAt timestamps in table and card views and sorts missing timestamps last', () => {
    const older = Date.UTC(2026, 0, 10, 8, 30);
    const newer = Date.UTC(2026, 5, 15, 14, 45);
    storeState.hosts = [
      {
        host: 'legacy.example.com',
        port: 22,
        keyType: 'ED25519',
        fingerprint: 'SHA256:legacy',
      },
      {
        host: 'newer.example.com',
        port: 22,
        keyType: 'ECDSA',
        fingerprint: 'SHA256:newer',
        trustedAt: newer,
      },
      {
        host: 'older.example.com',
        port: 2222,
        keyType: 'RSA',
        fingerprint: 'SHA256:older',
        trustedAt: older,
      },
    ];

    const expectedOlder = formatWorkbenchTimestamp(older, 'en-US')!;
    const expectedNewer = formatWorkbenchTimestamp(newer, 'en-US')!;

    const { unmount } = render(<KnownHostsPanel />);
    expect(screen.getByText(`workbench.knownHosts.trustedAt:${expectedOlder}`)).toBeInTheDocument();
    expect(screen.getByText(`workbench.knownHosts.trustedAt:${expectedNewer}`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.view.table' }));
    const table = screen.getByRole('table', { name: 'workbench.knownHosts.title' });
    expect(within(table).getByText('workbench.knownHosts.table.trustedAt')).toBeInTheDocument();
    expect(within(table).getByText(expectedOlder)).toBeInTheDocument();
    expect(within(table).getByText(expectedNewer)).toBeInTheDocument();
    expect(within(table).getByText('—')).toBeInTheDocument();

    const sortButtons = within(table).getAllByRole('button', { name: 'workbench.connections.table.sortBy' });
    const trustedAtSortButton = sortButtons[1];
    const rows = () => within(table).getAllByRole('row').slice(1).map((row) => row.textContent ?? '');

    fireEvent.click(trustedAtSortButton);
    expect(rows()[0]).toContain('older.example.com:2222');
    expect(rows()[1]).toContain('newer.example.com:22');
    expect(rows()[2]).toContain('legacy.example.com:22');

    fireEvent.click(trustedAtSortButton);
    expect(rows()[0]).toContain('newer.example.com:22');
    expect(rows()[1]).toContain('older.example.com:2222');
    expect(rows()[2]).toContain('legacy.example.com:22');
    expect(
      readWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.knownHosts, ['host', 'trustedAt']),
    ).toEqual({ column: 'trustedAt', direction: 'desc' });

    unmount();
    render(<KnownHostsPanel />);
    const restoredTable = screen.getByRole('table', { name: 'workbench.knownHosts.title' });
    const restoredSortButtons = within(restoredTable).getAllByRole('button', {
      name: 'workbench.connections.table.sortBy',
    });
    expect(restoredSortButtons[1].closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(within(restoredTable).getAllByRole('row')[1].textContent ?? '').toContain('newer.example.com:22');
  });
});
