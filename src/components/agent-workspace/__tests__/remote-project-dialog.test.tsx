import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TooltipProvider } from '@/components/ui/tooltip';
import { initI18n, t } from '@/locales';
import { useProfileStore } from '@/stores/profileStore';
import { RemoteProjectDialog } from '../remote-project-dialog';

const invokeListRemoteDirectoryMock = vi.fn();
const invokeSupersedeRemoteDirectoryRequestMock = vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined);
const isTauriRuntimeMock = vi.fn(() => true);

vi.mock('@/lib/ipc/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ipc/tauri')>();
  return {
    ...actual,
    isTauriRuntime: () => isTauriRuntimeMock(),
    invokeListRemoteDirectory: (...args: unknown[]) => invokeListRemoteDirectoryMock(...args),
    invokeSupersedeRemoteDirectoryRequest: (...args: unknown[]) => invokeSupersedeRemoteDirectoryRequestMock(...args),
  };
});

describe('RemoteProjectDialog', () => {
  beforeAll(async () => {
    await initI18n('en-US');
  });

  beforeEach(() => {
    invokeListRemoteDirectoryMock.mockReset();
    invokeSupersedeRemoteDirectoryRequestMock.mockReset();
    invokeSupersedeRemoteDirectoryRequestMock.mockResolvedValue(undefined);
    isTauriRuntimeMock.mockReturnValue(true);
    invokeListRemoteDirectoryMock.mockImplementation(async (req: { path?: string }) => {
      if (req.path === '/') {
        return {
          path: '/',
          entries: [
            { name: 'srv', path: '/srv', kind: 'directory', size: 0, modified: 0 },
            { name: 'etc', path: '/etc', kind: 'directory', size: 0, modified: 0 },
          ],
        };
      }
      if (req.path === '/srv') {
        return {
          path: '/srv',
          entries: [
            { name: 'api-gateway', path: '/srv/api-gateway', kind: 'directory', size: 0, modified: 0 },
          ],
        };
      }
      return { path: req.path ?? '/', entries: [] };
    });
    useProfileStore.setState({
      profiles: [
        {
          id: 'prof-1',
          name: 'edge-01',
          host: '175.178.66.45',
          port: 22,
          username: 'root',
          authMethod: 'key',
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'prof-2',
          name: 'prod-hk',
          host: '47.242.88.19',
          port: 2222,
          username: 'deploy',
          authMethod: 'key',
          createdAt: 2,
          updatedAt: 2,
        },
      ],
      ensurePassword: vi.fn(async (profile) => profile),
    });
  });

  it('auto-loads the root tree, lazily expands subdirectories, and updates path input on selection', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();

    render(
      <TooltipProvider>
        <RemoteProjectDialog open onOpenChange={() => {}} onConfirm={onConfirm} />
      </TooltipProvider>,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('h-[min(560px,84vh)]');

    // Auto-loaded root children appear without clicking a separate Browse button.
    expect(await screen.findByRole('treeitem', { name: 'srv' })).toBeVisible();

    // Expand /srv lazily by clicking its chevron button.
    await user.click(screen.getByRole('button', {
      name: t('agentWorkspace.remoteProject.expandDir', { name: 'srv' }),
    }));
    const apiNode = await screen.findByRole('treeitem', { name: 'api-gateway' });
    expect(apiNode).toBeVisible();

    await user.click(apiNode);
    const input = screen.getByLabelText(t('agentWorkspace.remoteProject.pathLabel'));
    expect(input).toHaveValue('/srv/api-gateway');

    await user.click(screen.getByRole('button', { name: t('agentWorkspace.remoteProject.addConfirm') }));
    expect(onConfirm).toHaveBeenCalledWith({
      profileId: 'prof-1',
      path: '/srv/api-gateway',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      alias: 'edge-01',
    });
  });

  it('supports searching SSH hosts in the Combobox and preserves path input on background profile refresh', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(
      <TooltipProvider>
        <RemoteProjectDialog open onOpenChange={() => {}} onConfirm={onConfirm} />
      </TooltipProvider>,
    );

    const input = screen.getByLabelText(t('agentWorkspace.remoteProject.pathLabel'));
    await screen.findByRole('treeitem', { name: 'srv' });
    await user.clear(input);
    await user.type(input, '/srv/custom');

    // Simulate background profile refresh.
    useProfileStore.setState({
      profiles: [
        ...useProfileStore.getState().profiles,
        {
          id: 'prof-3',
          name: 'staging-03',
          host: '10.0.0.3',
          port: 22,
          username: 'ops',
          authMethod: 'key',
          createdAt: 3,
          updatedAt: 3,
        },
      ],
    });

    await waitFor(() => {
      expect(input).toHaveValue('/srv/custom');
    });

    // Search hosts by IP/alias in the Combobox.
    const hostInput = screen.getByLabelText(t('agentWorkspace.remoteProject.hostLabel'));
    await user.clear(hostInput);
    await user.type(hostInput, '47.242.88.19');
    const option = await screen.findByRole('option', { name: /prod-hk/i });
    await user.click(option);

    // Switching host resets path to '/' and reloads the new host root tree.
    await waitFor(() => {
      expect(input).toHaveValue('/');
    });
    await user.click(screen.getByRole('button', { name: t('agentWorkspace.remoteProject.addConfirm') }));
    expect(onConfirm).toHaveBeenCalledWith({
      profileId: 'prof-2',
      path: '/',
      host: '47.242.88.19',
      port: 2222,
      username: 'deploy',
      alias: 'prod-hk',
    });
  });

  it('validates absolute paths and shows retry inside the tree pane on connection error without blocking add', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    invokeListRemoteDirectoryMock.mockRejectedValueOnce(new Error('SSH connection refused'));

    render(
      <TooltipProvider>
        <RemoteProjectDialog open onOpenChange={() => {}} onConfirm={onConfirm} />
      </TooltipProvider>,
    );

    expect(await screen.findByText(t('error.connectionFailed'))).toBeVisible();
    expect(screen.queryByText('SSH connection refused')).toBeNull();
    expect(screen.getByRole('button', { name: t('agentWorkspace.remoteProject.retry') })).toBeVisible();

    const input = screen.getByLabelText(t('agentWorkspace.remoteProject.pathLabel'));
    await user.clear(input);
    await user.type(input, 'srv/relative');
    await user.click(screen.getByRole('button', { name: t('agentWorkspace.remoteProject.addConfirm') }));
    expect(await screen.findByText(t('agentWorkspace.remoteProject.invalidPath'))).toBeVisible();
    expect(onConfirm).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, '/etc/nginx');
    await user.click(screen.getByRole('button', { name: t('agentWorkspace.remoteProject.addConfirm') }));
    expect(onConfirm).toHaveBeenCalledWith({
      profileId: 'prof-1',
      path: '/etc/nginx',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      alias: 'edge-01',
    });
  });

  it('formats structured RemoteFsError payloads and recovers on Retry when initialPath is nested', async () => {
    const user = userEvent.setup();
    invokeListRemoteDirectoryMock.mockRejectedValueOnce({
      type: 'Other',
      payload: { message: 'Permission denied by remote host' },
    });

    render(
      <TooltipProvider>
        <RemoteProjectDialog
          open
          mode="rebind"
          initialProfileId="prof-1"
          initialPath="/srv/api-gateway"
          onOpenChange={() => {}}
          onConfirm={vi.fn()}
        />
      </TooltipProvider>,
    );

    expect(await screen.findByText(t('sftp.nav.error.permissionDenied', { path: '/' }))).toBeVisible();
    expect(screen.queryByText('Permission denied by remote host')).toBeNull();
    expect(screen.queryByText('[object Object]')).toBeNull();

    // Retry must reload from '/' through ancestors rather than only fetching '/srv/api-gateway'.
    await user.click(screen.getByRole('button', { name: t('agentWorkspace.remoteProject.retry') }));
    expect(await screen.findByRole('treeitem', { name: 'api-gateway' })).toBeVisible();
  });

  it('uses per-path request keys, ignores superseded errors, validates path segments, and surfaces jump errors', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();

    render(
      <TooltipProvider>
        <RemoteProjectDialog open onOpenChange={() => {}} onConfirm={onConfirm} />
      </TooltipProvider>,
    );

    expect(await screen.findByRole('treeitem', { name: 'srv' })).toBeVisible();

    // Expanding two sibling folders uses distinct requestKey values so they do not cancel each other.
    invokeListRemoteDirectoryMock.mockClear();
    invokeListRemoteDirectoryMock.mockImplementation(async (req: { path?: string }) => {
      if (req.path === '/etc') {
        throw { type: 'Other', payload: { message: 'remote directory request superseded' } };
      }
      if (req.path === '/srv/missing') {
        throw { type: 'Other', payload: { message: 'failed to list remote directory: [SFTP(2)] no such file' } };
      }
      if (req.path === '/srv') {
        return {
          path: '/srv',
          entries: [{ name: 'api-gateway', path: '/srv/api-gateway', kind: 'directory', size: 0, modified: 0 }],
        };
      }
      return { path: req.path ?? '/', entries: [] };
    });

    await user.click(screen.getByRole('button', {
      name: t('agentWorkspace.remoteProject.expandDir', { name: 'srv' }),
    }));
    await user.click(screen.getByRole('button', {
      name: t('agentWorkspace.remoteProject.expandDir', { name: 'etc' }),
    }));

    expect(await screen.findByRole('treeitem', { name: 'api-gateway' })).toBeVisible();
    const requestKeys = invokeListRemoteDirectoryMock.mock.calls.map(
      (call) => (call[0] as { requestKey?: string }).requestKey,
    );
    expect(new Set(requestKeys).size).toBe(2);
    expect(screen.queryByText('remote directory request superseded')).toBeNull();

    // Invalid path segments ('..' / '//') are rejected.
    const input = screen.getByLabelText(t('agentWorkspace.remoteProject.pathLabel'));
    await user.clear(input);
    await user.type(input, '/srv/../etc');
    await user.click(screen.getByRole('button', { name: t('agentWorkspace.remoteProject.addConfirm') }));
    expect(await screen.findByText(t('agentWorkspace.remoteProject.invalidPath'))).toBeVisible();
    expect(onConfirm).not.toHaveBeenCalled();

    // Jumping to a nonexistent path surfaces a localized error without raw SFTP codes.
    await user.clear(input);
    await user.type(input, '/srv/missing{Enter}');
    expect(await screen.findByText(t('sftp.nav.error.notFound', { path: '/srv/missing' }))).toBeVisible();
    expect(screen.queryByText(/SFTP\(2\)/)).toBeNull();
    expect(input).toHaveClass('text-foreground');
  });
});
