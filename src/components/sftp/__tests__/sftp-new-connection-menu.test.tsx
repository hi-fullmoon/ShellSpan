import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SftpNewConnectionMenu } from '../sftp-new-connection-menu';
import { useAppStore } from '@/stores/appStore';
import { useProfileStore } from '@/stores/profileStore';
import { useRecentProfilesStore } from '@/stores/recentProfilesStore';
import type { ConnectionProfile } from '@/types';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

const initialProfile = useProfileStore.getState();
const initialApp = useAppStore.getState();
const initialRecent = useRecentProfilesStore.getState();

const profile: ConnectionProfile = {
  id: 'p1',
  name: 'Alpha',
  host: 'host1.io',
  port: 22,
  username: 'user1',
  authMethod: 'password',
  createdAt: 0,
  updatedAt: 0,
};

describe('SftpNewConnectionMenu', () => {
  beforeEach(() => {
    useProfileStore.setState(initialProfile, true);
    useAppStore.setState(initialApp, true);
    useRecentProfilesStore.setState(initialRecent, true);
  });

  afterEach(() => {
    cleanup();
    useProfileStore.setState(initialProfile, true);
    useAppStore.setState(initialApp, true);
    useRecentProfilesStore.setState(initialRecent, true);
  });

  it('connects only once when a profile row is double-clicked', () => {
    useProfileStore.setState({ profiles: [profile] });
    const onConnect = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <SftpNewConnectionMenu
        open
        onClose={onClose}
        onConnect={onConnect}
      />,
    );

    const row = screen.getByRole('button', { name: 'Alpha' });
    fireEvent.click(row, { detail: 1 });
    fireEvent.click(row, { detail: 2 });

    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(onConnect).toHaveBeenCalledWith(profile);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders an accessible dialog and focuses search when opened', async () => {
    useProfileStore.setState({ profiles: [profile] });

    render(
      <SftpNewConnectionMenu
        open
        onClose={vi.fn()}
        onConnect={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'sftp.newConnectionMenu.title' }),
    ).toBeInTheDocument();
    expect(screen.getByText('sftp.newConnectionMenu.description')).toBeInTheDocument();
    const searchInput = screen.getByPlaceholderText(
      'sftp.newConnectionMenu.searchPlaceholder',
    );
    await waitFor(() => {
      expect(searchInput).toHaveFocus();
    });
    expect(searchInput.parentElement).toHaveClass('h-10');
    expect(screen.getByRole('button', { name: 'common.close' })).toBeInTheDocument();
  });

  it('moves selection with arrow keys and connects with Enter', () => {
    const secondProfile: ConnectionProfile = {
      ...profile,
      id: 'p2',
      name: 'Beta',
      host: 'host2.io',
    };
    useProfileStore.setState({ profiles: [profile, secondProfile] });
    const onConnect = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <SftpNewConnectionMenu
        open
        onClose={onClose}
        onConnect={onConnect}
      />,
    );

    fireEvent.keyDown(document, { key: 'ArrowDown' });
    fireEvent.keyDown(document, { key: 'Enter' });

    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(onConnect).toHaveBeenCalledWith(secondProfile);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders the local folder icon with the same tinted background as profile icons', () => {
    useProfileStore.setState({ profiles: [profile] });

    render(
      <SftpNewConnectionMenu
        open
        onClose={vi.fn()}
        onConnect={vi.fn().mockResolvedValue(undefined)}
        onOpenLocal={vi.fn()}
      />,
    );

    const localIcon = screen
      .getByRole('button', { name: /sftp\.newConnectionMenu\.openLocal/ })
      .querySelector('span');
    const profileIcon = screen.getByRole('button', { name: 'Alpha' }).querySelector('span');

    expect(localIcon).toHaveClass('bg-primary/10', 'text-primary');
    expect(localIcon).not.toHaveClass('bg-primary', 'text-primary-foreground');
    expect(localIcon?.className).toBe(profileIcon?.className);
  });

  it('closes on Escape without activating a connection', () => {
    useProfileStore.setState({ profiles: [profile] });
    const onConnect = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <SftpNewConnectionMenu
        open
        onClose={onClose}
        onConnect={onConnect}
      />,
    );

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConnect).not.toHaveBeenCalled();
  });

  it('keeps a definite dialog height and shrink chain so the profile list can scroll', () => {
    useProfileStore.setState({ profiles: [profile] });

    render(
      <SftpNewConnectionMenu
        open
        onClose={vi.fn()}
        onConnect={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveClass('h-[76vh]', 'max-h-[76vh]', 'flex-col', 'overflow-hidden');

    expect(dialog.querySelector('[data-slot="dialog-header"]')).toHaveClass('shrink-0');
    expect(dialog.querySelector('[data-slot="dialog-footer"]')).toHaveClass('shrink-0');

    const scrollArea = dialog.querySelector('[data-slot="scroll-area"]');
    expect(scrollArea).toHaveClass('min-h-0', 'flex-1');
    expect(scrollArea).not.toHaveClass('min-h-32');
    expect(dialog.querySelectorAll('[data-slot="separator"]')).toHaveLength(1);
  });

  it('moves selection with Ctrl+J and Ctrl+K', () => {
    useProfileStore.setState({ profiles: [profile] });

    render(
      <SftpNewConnectionMenu
        open
        onClose={vi.fn()}
        onConnect={vi.fn().mockResolvedValue(undefined)}
        onOpenLocal={vi.fn()}
      />,
    );

    const localRow = screen.getByRole('button', { name: /sftp\.newConnectionMenu\.openLocal/ });
    const profileRow = screen.getByRole('button', { name: 'Alpha' });

    expect(localRow).toHaveClass('bg-accent');
    fireEvent.keyDown(document, { key: 'j', ctrlKey: true });
    expect(profileRow).toHaveClass('bg-accent');
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(localRow).toHaveClass('bg-accent');
  });

  it('highlights the active local and profile rows with accent styling', () => {
    useProfileStore.setState({ profiles: [profile] });

    render(
      <SftpNewConnectionMenu
        open
        onClose={vi.fn()}
        onConnect={vi.fn().mockResolvedValue(undefined)}
        onOpenLocal={vi.fn()}
      />,
    );

    const localRow = screen.getByRole('button', { name: /sftp\.newConnectionMenu\.openLocal/ });
    const profileRow = screen.getByRole('button', { name: 'Alpha' });

    expect(localRow).toHaveAttribute('data-variant', 'ghost');
    expect(localRow).toHaveClass('bg-accent', 'text-accent-foreground');
    expect(profileRow).toHaveAttribute('data-variant', 'ghost');
    expect(profileRow).not.toHaveClass('bg-accent');

    fireEvent.mouseEnter(profileRow);

    expect(profileRow).toHaveAttribute('data-variant', 'ghost');
    expect(profileRow).toHaveClass('bg-accent', 'text-accent-foreground');
    expect(localRow).not.toHaveClass('bg-accent');
  });

  it('separates recent and saved connections and displays the configured shortcut', () => {
    const savedProfile: ConnectionProfile = {
      ...profile,
      id: 'p2',
      name: 'Beta',
      host: 'host2.io',
    };
    useProfileStore.setState({ profiles: [profile, savedProfile] });
    useRecentProfilesStore.setState({ recentIds: ['p1'] });
    useAppStore.setState((state) => ({
      shortcuts: { ...state.shortcuts, newSftpConnection: 'Mod+Shift+N' },
    }));

    render(
      <SftpNewConnectionMenu
        open
        onClose={vi.fn()}
        onConnect={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const recentSection = screen.getByRole('region', { name: 'terminal.newTabMenu.recentConnections' });
    const savedSection = screen.getByRole('region', { name: 'terminal.newTabMenu.savedConnections' });
    expect(within(recentSection).getByRole('button', { name: 'Alpha' })).toBeInTheDocument();
    expect(within(recentSection).queryByRole('button', { name: 'Beta' })).not.toBeInTheDocument();
    expect(within(savedSection).getByRole('button', { name: 'Beta' })).toBeInTheDocument();
    expect(screen.queryByText('⌘ K')).not.toBeInTheDocument();
    expect(screen.queryByText('Ctrl K')).not.toBeInTheDocument();
  });
});
