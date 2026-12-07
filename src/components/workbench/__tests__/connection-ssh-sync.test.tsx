import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Workbench from '../index';
import { useAppStore } from '@/stores/appStore';
import { useProfileStore } from '@/stores/profileStore';
import { useKeychainStore } from '@/stores/keychainStore';
import { OPENSSH_CONFIG_PATH, OPENSSH_SYNC_GROUP } from '@/lib/connections/connection-import';
import type { ConnectionProfile } from '@/types';

const mockReadTextFile = vi.fn<(path: string) => Promise<string>>();
const mockShowSuccess = vi.fn();
const mockShowError = vi.fn();
const mockShowInfo = vi.fn();

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

vi.mock('@/hooks/useToast', () => ({
  useToast: () => ({
    toast: mockShowInfo,
    info: mockShowInfo,
    success: mockShowSuccess,
    error: mockShowError,
  }),
}));

vi.mock('@/hooks/useConnectSession', () => ({
  useConnectSession: () => ({ connect: vi.fn() }),
}));

vi.mock('@/hooks/useSftpConnectionOpener', () => ({
  useSftpConnectionOpener: () => ({
    open: vi.fn(),
    hostKeyDialog: {
      open: false,
      host: '',
      port: 22,
      fingerprint: '',
      mismatch: false,
      onTrust: vi.fn(),
    },
    closeHostKeyDialog: vi.fn(),
  }),
}));

vi.mock('@/lib/ipc/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ipc/tauri')>();
  return {
    ...actual,
    invokeReadTextFile: (path: string) => mockReadTextFile(path),
  };
});

vi.mock('../connection-form-drawer', () => ({ ConnectionFormDrawer: () => null }));
vi.mock('../known-hosts-panel', () => ({ KnownHostsPanel: () => null }));
vi.mock('../keychain-panel', () => ({ KeychainPanel: () => null }));
vi.mock('../log-panel', () => ({ LogPanel: () => null }));
vi.mock('../monitor-panel', () => ({ MonitorPanel: () => null }));
vi.mock('../port-forward-panel', () => ({ PortForwardPanel: () => null }));
vi.mock('../connection-import-dialog', () => ({ ConnectionImportDialog: () => null }));

const initialAppState = useAppStore.getState();
const initialProfileState = useProfileStore.getState();
const initialKeychainState = useKeychainStore.getState();

describe('Workbench ~/.ssh/config sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({ ...initialAppState, activeWorkbenchTab: 'connections' }, true);
    useProfileStore.setState({ ...initialProfileState, profiles: [], initialized: true }, true);
    useKeychainStore.setState({ ...initialKeychainState, keys: [], initialized: true }, true);
  });

  const triggerSyncFromMenu = (): void => {
    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'workbench.connections.syncSshConfig' }));
  };

  it('syncs hosts from ~/.ssh/config into the ~/.ssh/config group and shows added toast', async () => {
    mockReadTextFile.mockImplementation(async (path) => {
      if (path === OPENSSH_CONFIG_PATH) {
        return 'Host abu-server\n  HostName 47.120.76.178\n  User root\n';
      }
      throw new Error(`unexpected read: ${path}`);
    });
    const addProfile = vi.fn(async (profile) => ({
      ...profile,
      id: 'profile-abu',
      createdAt: 1,
      updatedAt: 1,
    }));
    useProfileStore.setState({ addProfile });

    render(<Workbench />);
    fireEvent.click(screen.getByRole('button', { name: 'workbench.connections.syncSshConfig' }));

    await waitFor(() => {
      expect(mockShowSuccess).toHaveBeenCalledWith(
        'workbench.connections.syncSshConfigAdded:{"count":1}',
      );
    });
    expect(mockReadTextFile).toHaveBeenCalledWith(OPENSSH_CONFIG_PATH);
    expect(addProfile).toHaveBeenCalledWith(expect.objectContaining({
      name: 'abu-server',
      host: '47.120.76.178',
      port: 22,
      username: 'root',
      authMethod: 'password',
      group: OPENSSH_SYNC_GROUP,
    }));
  });

  it('reports up-to-date when synced profiles already match ~/.ssh/config', async () => {
    mockReadTextFile.mockResolvedValue('Host abu-server\n  HostName 47.120.76.178\n  User root\n');
    const existing: ConnectionProfile = {
      id: 'profile-abu',
      name: 'abu-server',
      host: '47.120.76.178',
      port: 22,
      username: 'root',
      authMethod: 'password',
      group: OPENSSH_SYNC_GROUP,
      createdAt: 1,
      updatedAt: 1,
    };
    const updateProfile = vi.fn();
    useProfileStore.setState({ profiles: [existing], updateProfile });

    render(<Workbench />);
    triggerSyncFromMenu();

    await waitFor(() => {
      expect(mockShowSuccess).toHaveBeenCalledWith('workbench.connections.syncSshConfigUpToDate');
    });
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it('shows a dedicated error toast when ~/.ssh/config does not exist', async () => {
    mockReadTextFile.mockRejectedValue(
      new Error('failed to read file /Users/test/.ssh/config: No such file or directory (os error 2)'),
    );

    render(<Workbench />);
    triggerSyncFromMenu();

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith('workbench.connections.syncSshConfigNotFound');
    });
  });

  it('shows an info toast when ~/.ssh/config contains no syncable hosts', async () => {
    mockReadTextFile.mockResolvedValue('Host *\n  ServerAliveInterval 60\n');

    render(<Workbench />);
    triggerSyncFromMenu();

    await waitFor(() => {
      expect(mockShowInfo).toHaveBeenCalledWith('workbench.connections.syncSshConfigEmpty');
    });
  });
});
