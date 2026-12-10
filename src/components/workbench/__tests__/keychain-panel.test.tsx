import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { KeychainPanel } from '../keychain-panel';
import { formatWorkbenchTimestamp } from '../shared';
import {
  WORKBENCH_TABLE_SORT_STORAGE_KEYS,
  WORKBENCH_VIEW_STORAGE_KEYS,
  readWorkbenchTableSort,
  readWorkbenchViewMode,
  saveWorkbenchTableSort,
  saveWorkbenchViewMode,
} from '../workbench-view-mode';
import { useKeychainStore } from '@/stores/keychainStore';
import { useProfileStore } from '@/stores/profileStore';
import type { ConnectionProfile } from '@/types';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, string | number>) => (
      key === 'workbench.keychain.updatedAt' && vars?.time ? `${key}:${vars.time}` : key
    ),
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

vi.mock('@/hooks/useToast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
  }),
}));

describe('KeychainPanel', () => {
  const initialKeychain = useKeychainStore.getState();
  const initialProfiles = useProfileStore.getState();

  beforeEach(() => {
    saveWorkbenchViewMode(WORKBENCH_VIEW_STORAGE_KEYS.keychain, 'card');
    saveWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.keychain, null);
    useKeychainStore.setState(initialKeychain, true);
    useProfileStore.setState(initialProfiles, true);
    useKeychainStore.setState({
      keys: [
        { id: 'profile-1', label: 'Server password', keyType: 'profile', kind: 'password', service: 'com.shellspan.profile-password' },
        { id: 'key-1', label: 'Server key', keyType: 'rsa', kind: 'keyFile', service: 'com.shellspan.key' },
      ],
      initialized: true,
    });
  });

  it('renders profile password keychains without an edit button', () => {
    render(<KeychainPanel />);

    expect(screen.getByText('Server password')).toBeInTheDocument();
    const editButtons = screen.queryAllByRole('button', {
      name: 'common.edit',
      hidden: true,
    });
    expect(editButtons).toHaveLength(1);
  });

  it('renders regular key keychains with an edit button', () => {
    render(<KeychainPanel />);

    expect(screen.getByText('Server key')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'common.edit', hidden: true }),
    ).toBeInTheDocument();
  });

  it('uses readable credential labels and opens metadata without retrieving a private key', () => {
    render(<KeychainPanel />);

    expect(screen.getByText('workbench.keychain.password')).toBeInTheDocument();
    expect(screen.getByText('workbench.keychain.sshKey · RSA')).toBeInTheDocument();
    expect(screen.queryByText('PROFILE')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }));
    expect(screen.getByLabelText('common.label')).toHaveValue('Server key');
    expect(screen.queryByLabelText('common.privateKey')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'workbench.keychain.viewPrivateKey' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'workbench.keychain.replacePrivateKey' }));
    expect(screen.getByLabelText('common.privateKey')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    expect(screen.getByText('keychain.form.privateKeyRequired')).toBeInTheDocument();
  });

  it('renders delete buttons for all keychains', () => {
    render(<KeychainPanel />);

    const deleteButtons = screen.getAllByRole('button', {
      name: 'common.delete',
      hidden: true,
    });
    expect(deleteButtons).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'workbench.keychain.forgetPassword' })).toBeInTheDocument();
  });

  it('spaces credential cards with the workbench grid gap', () => {
    const { container } = render(<KeychainPanel />);

    const grid = container.querySelector('.grid') as HTMLElement;
    expect(grid).toHaveStyle({ gap: '0.75rem' });
  });

  it('renders the header refresh action as a text button', () => {
    render(<KeychainPanel />);

    const header = screen.getByRole('banner');
    expect(within(header).getByRole('button', { name: 'common.refresh' }))
      .toHaveTextContent('common.refresh');
    const search = within(header).getByRole('textbox', {
      name: 'workbench.keychain.searchPlaceholder',
    });
    expect(search.parentElement).toHaveAttribute('data-slot', 'input-group');
  });

  it('creates key-file keys only and hides the kind selector', () => {
    render(<KeychainPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'common.create' }));

    expect(screen.getByRole('dialog').querySelector('[data-slot="drawer-footer"]')).toHaveClass(
      'shrink-0',
      'px-4',
      'pb-4',
      'pt-3',
    );
    expect(
      screen.getByPlaceholderText('keychain.form.privateKeyPlaceholder'),
    ).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText('keychain.form.publicKeyOptionalPlaceholder'),
    ).toBeInTheDocument();
    expect(
      screen.queryByPlaceholderText('keychain.form.passwordPlaceholder'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText('workbench.keychain.newSubtitle'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('common.label')).toHaveAttribute('autocomplete', 'off');
    expect(screen.getByLabelText('common.privateKey')).toHaveAttribute('autocomplete', 'off');
  });

  it('confirms public key copying inside its button', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<KeychainPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'common.create' }));
    fireEvent.change(screen.getByLabelText('common.publicKey'), { target: { value: 'ssh-ed25519 PUBLIC_TEST_KEY example' } });
    fireEvent.click(screen.getByRole('button', { name: 'workbench.keychain.copyPublicKey' }));
    const copied = await screen.findByRole('button', { name: 'common.copied' });
    expect(copied.querySelector('.lucide-check')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('ssh-ed25519 PUBLIC_TEST_KEY example');
  });

  it('focuses the first invalid field when saving an empty key', async () => {
    render(<KeychainPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'common.create' }));
    const publicKeyInput = screen.getByLabelText('common.publicKey');
    publicKeyInput.focus();
    expect(publicKeyInput).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    const labelInput = screen.getByLabelText('common.label');
    await waitFor(() => expect(labelInput).toHaveFocus());
    expect(labelInput).toHaveAttribute('aria-invalid', 'true');
    expect(labelInput).toHaveAttribute('aria-describedby', 'keychain-label-error');
    expect(screen.getByText('keychain.form.labelRequired')).toHaveAttribute('role', 'alert');
  });

  it('clears dangling keychain references on profiles after deleting a key', async () => {
    const removeKey = vi.fn().mockResolvedValue(['p1', 'p2']);
    useKeychainStore.setState({ removeKey });

    const makeProfile = (id: string, keychainKeyId?: string): ConnectionProfile => ({
      id,
      name: id,
      host: 'h',
      port: 22,
      username: 'u',
      authMethod: 'key',
      keychainKeyId,
      createdAt: 0,
      updatedAt: 0,
    });
    useProfileStore.setState({
      profiles: [
        makeProfile('p1', 'key-1'),
        {
          ...makeProfile('p2'),
          jumpHost: {
            host: 'jump',
            port: 22,
            username: 'jump',
            authMethod: 'key',
            keychainKeyId: 'key-1',
          },
        },
        makeProfile('p3', 'other-key'),
      ],
    });

    render(<KeychainPanel />);

    const deleteButtons = screen.getAllByRole('button', {
      name: 'common.delete',
      hidden: true,
    });
    fireEvent.click(deleteButtons[0]);

    const confirmButton = await screen.findByRole('button', { name: 'common.delete' });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(useProfileStore.getState().getProfile('p1')?.keychainKeyId).toBeUndefined();
    });
    expect(removeKey).toHaveBeenCalledWith('key-1');
    expect(useProfileStore.getState().getProfile('p2')?.jumpHost?.keychainKeyId).toBeUndefined();
    expect(useProfileStore.getState().getProfile('p3')?.keychainKeyId).toBe('other-key');
  });

  it('clears an in-memory profile password after deleting its credential', async () => {
    const removeKey = vi.fn().mockResolvedValue([]);
    useKeychainStore.setState({ removeKey });
    useProfileStore.setState({
      profiles: [{
        id: 'profile-1',
        name: 'Server',
        host: 'h',
        port: 22,
        username: 'u',
        authMethod: 'password',
        password: 'secret',
        createdAt: 0,
        updatedAt: 0,
      }],
    });

    render(<KeychainPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'workbench.keychain.forgetPassword' }));
    fireEvent.click(await screen.findByRole('button', { name: 'workbench.keychain.forgetPassword' }));

    await waitFor(() => {
      expect(useProfileStore.getState().getProfile('profile-1')?.password).toBeUndefined();
    });
    expect(removeKey).toHaveBeenCalledWith('profile-1');
  });

  it('switches to table view, sorts credentials, and persists the preference locally', () => {
    const { unmount } = render(<KeychainPanel />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.view.table' }));
    expect(readWorkbenchViewMode(WORKBENCH_VIEW_STORAGE_KEYS.keychain)).toBe('table');

    const table = screen.getByRole('table', { name: 'workbench.keychain.title' });
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(within(table).getByText('Server key')).toBeInTheDocument();
    expect(within(table).getByText('Server password')).toBeInTheDocument();

    const sortButtons = within(table).getAllByRole('button', { name: 'workbench.connections.table.sortBy' });
    fireEvent.click(sortButtons[0]);
    const rows = () => within(table).getAllByRole('row').slice(1).map((row) => row.textContent ?? '');
    expect(rows()[0]).toContain('Server key');
    fireEvent.click(sortButtons[0]);
    expect(rows()[0]).toContain('Server password');
    expect(
      readWorkbenchTableSort(WORKBENCH_TABLE_SORT_STORAGE_KEYS.keychain, ['name', 'type', 'updatedAt']),
    ).toEqual({ column: 'name', direction: 'desc' });

    unmount();
    render(<KeychainPanel />);
    const restoredTable = screen.getByRole('table', { name: 'workbench.keychain.title' });
    const restoredSortButtons = within(restoredTable).getAllByRole('button', {
      name: 'workbench.connections.table.sortBy',
    });
    expect(restoredSortButtons[0].closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(within(restoredTable).getAllByRole('row')[1].textContent ?? '').toContain('Server password');
  });

  it('displays updatedAt timestamps in table and card views and sorts missing timestamps last', () => {
    const older = Date.UTC(2026, 1, 2, 9, 15);
    const newer = Date.UTC(2026, 6, 20, 18, 30);
    useKeychainStore.setState({
      keys: [
        { id: 'no-time', label: 'Legacy key', keyType: 'rsa', kind: 'keyFile', service: 'com.shellspan.key' },
        { id: 'newer-key', label: 'Newer key', keyType: 'ed25519', kind: 'keyFile', service: 'com.shellspan.key', updatedAt: newer },
        { id: 'older-key', label: 'Older key', keyType: 'rsa', kind: 'keyFile', service: 'com.shellspan.key', updatedAt: older },
      ],
      initialized: true,
    });

    const expectedOlder = formatWorkbenchTimestamp(older, 'en-US')!;
    const expectedNewer = formatWorkbenchTimestamp(newer, 'en-US')!;

    render(<KeychainPanel />);
    expect(screen.getByText(`workbench.keychain.updatedAt:${expectedOlder}`)).toBeInTheDocument();
    expect(screen.getByText(`workbench.keychain.updatedAt:${expectedNewer}`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.view.table' }));
    const table = screen.getByRole('table', { name: 'workbench.keychain.title' });
    expect(within(table).getByText('workbench.keychain.table.updatedAt')).toBeInTheDocument();
    expect(within(table).getByText(expectedOlder)).toBeInTheDocument();
    expect(within(table).getByText(expectedNewer)).toBeInTheDocument();
    expect(within(table).getByText('—')).toBeInTheDocument();

    const sortButtons = within(table).getAllByRole('button', { name: 'workbench.connections.table.sortBy' });
    const updatedAtSortButton = sortButtons[2];
    const rows = () => within(table).getAllByRole('row').slice(1).map((row) => row.textContent ?? '');

    fireEvent.click(updatedAtSortButton);
    expect(rows()[0]).toContain('Older key');
    expect(rows()[1]).toContain('Newer key');
    expect(rows()[2]).toContain('Legacy key');

    fireEvent.click(updatedAtSortButton);
    expect(rows()[0]).toContain('Newer key');
    expect(rows()[1]).toContain('Older key');
    expect(rows()[2]).toContain('Legacy key');
  });

  it('places title, type badge, and association in the card header and timestamp with actions in the card footer', () => {
    const updatedAt = Date.UTC(2026, 10, 12, 12, 38);
    const makeProfile = (id: string, host: string): ConnectionProfile => ({
      id,
      name: id,
      host,
      port: 22,
      username: 'root',
      authMethod: 'key',
      keychainKeyId: 'multi-key',
      createdAt: 0,
      updatedAt: 0,
    });
    useProfileStore.setState({
      profiles: [
        makeProfile('p1', '10.0.0.1'),
        makeProfile('p2', '10.0.0.2'),
      ],
    });
    useKeychainStore.setState({
      keys: [
        {
          id: 'multi-key',
          label: 'Prod Bastion',
          keyType: 'ed25519',
          kind: 'keyFile',
          service: 'com.shellspan.key',
          updatedAt,
        },
      ],
      initialized: true,
    });

    const { container } = render(<KeychainPanel />);
    const card = container.querySelector('[data-slot="management-card"]') as HTMLElement;
    expect(card).toBeInTheDocument();

    const header = card.querySelector('[data-slot="keychain-card-header"]') as HTMLElement;
    const footer = card.querySelector('[data-slot="keychain-card-footer"]') as HTMLElement;
    expect(header).toBeInTheDocument();
    expect(footer).toBeInTheDocument();
    expect(footer).toHaveClass('mt-auto');

    expect(within(header).getByText('Prod Bastion')).toBeInTheDocument();
    expect(within(header).getByText('workbench.keychain.sshKey · Ed25519')).toBeInTheDocument();
    const linkedTrigger = within(header).getByRole('button', { name: 'workbench.keychain.linkedCount' });
    expect(linkedTrigger).toHaveClass('px-0', 'h-auto');

    const expectedTime = formatWorkbenchTimestamp(updatedAt, 'en-US')!;
    expect(within(footer).getByText(`workbench.keychain.updatedAt:${expectedTime}`)).toBeInTheDocument();
    expect(within(footer).getByRole('button', { name: 'common.edit' })).toBeInTheDocument();
    expect(within(footer).getByRole('button', { name: 'common.delete' })).toBeInTheDocument();
    expect(within(header).queryByRole('button', { name: 'common.edit' })).not.toBeInTheDocument();
    expect(within(header).queryByRole('button', { name: 'common.delete' })).not.toBeInTheDocument();
  });
});
