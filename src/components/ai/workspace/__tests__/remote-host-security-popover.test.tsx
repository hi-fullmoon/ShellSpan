import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as tauri from '@/lib/ipc/tauri';
import { initI18n, t } from '@/locales';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useAppStore } from '@/stores/appStore';
import type { ConnectionProfile, ProfileSandbox, ProfileSudoPolicy } from '@/types';
import {
  RemoteHostSecurityNotice,
  RemoteHostSecurityPopover,
  useRemoteHostSecurity,
} from '../remote-host-security-popover';

vi.mock('@/components/workbench/connection-sandbox-dialog', () => ({
  ConnectionSandboxDialog: ({ open, profileId }: { open?: boolean; profileId: string }) =>
    open ? <div data-testid="mock-sandbox-dialog">sandbox:{profileId}</div> : null,
}));

vi.mock('@/components/workbench/connection-sudo-policy-dialog', () => ({
  ConnectionSudoPolicyDialog: ({
    open,
    profileId,
    onSaved,
  }: {
    open?: boolean;
    profileId: string;
    onSaved?: (summary: { operationCount: number; runnerEnabled: boolean; managedByOtherProfile?: string | null }) => void;
  }) =>
    open ? (
      <div data-testid="mock-sudo-dialog">
        <span>sudo:{profileId}</span>
        <button
          type="button"
          onClick={() => onSaved?.({ operationCount: 0, runnerEnabled: false, managedByOtherProfile: null })}
        >
          clear-mock-sudo
        </button>
      </div>
    ) : null,
}));

function makeProfile(overrides: Partial<ConnectionProfile> = {}): ConnectionProfile {
  return {
    id: 'profile-1',
    name: 'Prod API',
    host: '175.178.66.45',
    port: 22,
    username: 'root',
    authMethod: 'password',
    sandboxMode: 'guardedOps',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('RemoteHostSecurityPopover', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useAiSettingsStore.setState({ initialized: false, agentSandboxEnabled: false });
  });

  it('renders clean full-row interactive actions without nested bordered cards and opens dialogs on row click', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');

    const sandboxResponse: ProfileSandbox = {
      binding: 'profile-1',
      policy: { mode: 'guardedOps', workspace: '' },
    };
    const sudoResponse: ProfileSudoPolicy = {
      profileBinding: 'profile-1',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      revision: 'rev-1',
      runner: null,
      operations: [
        {
          id: 'op-1',
          label: 'Restart nginx',
          command: 'systemctl restart nginx',
        },
      ],
    };

    vi.spyOn(tauri, 'invokeGetProfileSandbox').mockResolvedValue(sandboxResponse);
    vi.spyOn(tauri, 'invokeGetProfileSudoPolicy').mockResolvedValue(sudoResponse);

    const user = userEvent.setup();
    render(<RemoteHostSecurityPopover profile={makeProfile()} disabled={false} />);

    const trigger = await screen.findByRole('button', { name: t('ai.composer.remoteSecurity.sudoBlocked') });
    expect(trigger).toHaveClass('ai-sandbox-trigger');

    await user.click(trigger);

    expect(await screen.findByText('root@175.178.66.45:22')).toBeInTheDocument();

    const popover = document.querySelector('[data-slot="popover-content"]');
    expect(popover).toHaveClass('ai-remote-security-popover');

    const separatorWrapper = popover?.querySelector('[data-slot="remote-security-separator"]');
    expect(separatorWrapper).toHaveClass('px-1');
    expect(separatorWrapper?.querySelector('[data-slot="separator"]')).toBeInTheDocument();

    const sandboxRow = screen.getByRole('button', { name: t('connection.sandbox.manage') });
    const sudoRow = screen.getByRole('button', { name: t('connection.sudo.manage') });
    expect(sandboxRow).toHaveAttribute('data-slot', 'remote-security-sandbox-row');
    expect(sandboxRow).toHaveClass('ai-remote-security-row');
    expect(sudoRow).toHaveAttribute('data-slot', 'remote-security-sudo-row');
    expect(sudoRow).toHaveClass('ai-remote-security-row');
    expect(await screen.findByText(t('connection.security.sudoCount', { count: 1 }))).toBeInTheDocument();
    expect(screen.getByText(t('connection.security.status.blockingTools'))).toBeInTheDocument();
    expect(screen.getByText(t('connection.security.sudoRootBlockingHint'))).toBeInTheDocument();

    await user.click(sandboxRow);
    expect(await screen.findByTestId('mock-sandbox-dialog')).toHaveTextContent('sandbox:profile-1');

    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: t('connection.sudo.manage') }));
    expect(await screen.findByTestId('mock-sudo-dialog')).toHaveTextContent('sudo:profile-1');
  });

  it('displays workspace path and dedicated runner badge cleanly on secondary lines', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');

    const sandboxResponse: ProfileSandbox = {
      binding: 'profile-2',
      policy: { mode: 'workspaceWrite', workspace: '/srv/app' },
    };
    const sudoResponse: ProfileSudoPolicy = {
      profileBinding: 'profile-2',
      host: '2001:db8::1',
      port: 2222,
      username: 'deploy',
      revision: 'rev-2',
      runner: {
        port: 2222,
        username: 'shellspan-runner',
        hostKeySha256: 'abc',
      },
      operations: [
        {
          id: 'op-1',
          label: 'Reload service',
          command: 'systemctl reload app',
        },
      ],
      managedByOtherProfile: 'Sibling Deploy',
    };

    vi.spyOn(tauri, 'invokeGetProfileSandbox').mockResolvedValue(sandboxResponse);
    vi.spyOn(tauri, 'invokeGetProfileSudoPolicy').mockResolvedValue(sudoResponse);

    const user = userEvent.setup();
    render(
      <RemoteHostSecurityPopover
        profile={makeProfile({
          id: 'profile-2',
          host: '2001:db8::1',
          port: 2222,
          username: 'deploy',
          sandboxMode: 'workspaceWrite',
        })}
        disabled={false}
      />,
    );

    await user.click(await screen.findByRole('button', { name: t('ai.composer.remoteSecurity.runnerOnly') }));

    expect(await screen.findByText('deploy@[2001:db8::1]:2222')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('/srv/app')).toBeInTheDocument();
      expect(screen.getByText(t('connection.security.sudoRunnerBadge'))).toBeInTheDocument();
    });
  });

  it('shows disabled and root-not-needed statuses cleanly', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');

    vi.spyOn(tauri, 'invokeGetProfileSandbox').mockResolvedValue({
      binding: 'profile-3',
      policy: null,
    });
    vi.spyOn(tauri, 'invokeGetProfileSudoPolicy').mockResolvedValue({
      profileBinding: 'profile-3',
      host: '10.0.0.5',
      port: 22,
      username: 'root',
      revision: null,
      runner: null,
      operations: [],
    });

    const user = userEvent.setup();
    render(
      <RemoteHostSecurityPopover
        profile={makeProfile({
          id: 'profile-3',
          host: '10.0.0.5',
          username: 'root',
          sandboxMode: undefined,
        })}
        disabled={false}
      />,
    );

    await user.click(screen.getByRole('button', { name: t('ai.composer.remoteSandbox.off') }));
    expect(await screen.findByText(t('connection.security.status.disabled'))).toBeInTheDocument();
    expect(await screen.findByText(t('connection.security.status.rootNotNeeded'))).toBeInTheDocument();
  });

  it('surfaces locked state when runner has zero operations or another profile holds the lock, while keeping remote sandbox active when local sandbox is off', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');

    vi.spyOn(tauri, 'invokeGetProfileSandbox').mockResolvedValue({
      binding: 'profile-4',
      policy: null,
    });
    vi.spyOn(tauri, 'invokeGetProfileSudoPolicy').mockResolvedValue({
      profileBinding: 'profile-4',
      host: '10.0.0.6',
      port: 22,
      username: 'ops',
      revision: 'rev-empty',
      runner: { port: 2222, username: 'shellspan-runner', hostKeySha256: 'SHA256:abc' },
      operations: [],
    });

    const user = userEvent.setup();
    const { unmount } = render(
      <RemoteHostSecurityPopover
        profile={makeProfile({ id: 'profile-4', host: '10.0.0.6', username: 'ops', sandboxMode: undefined })}
        disabled={false}
      />,
    );

    const emptyRunnerTrigger = await screen.findByRole('button', { name: t('ai.composer.remoteSecurity.sudoBlocked') });
    await user.click(emptyRunnerTrigger);
    expect(await screen.findByText(t('connection.security.sudoRunnerEmptyHint'))).toBeInTheDocument();
    unmount();

    vi.spyOn(tauri, 'invokeGetProfileSudoPolicy').mockResolvedValue({
      profileBinding: 'profile-5',
      host: '10.0.0.6',
      port: 22,
      username: 'ops',
      revision: null,
      runner: null,
      operations: [],
      managedByOtherProfile: 'Prod Elevated',
    });
    const second = render(
      <RemoteHostSecurityPopover
        profile={makeProfile({ id: 'profile-5', host: '10.0.0.6', username: 'ops', sandboxMode: undefined })}
        disabled={false}
      />,
    );
    const otherProfileTrigger = await screen.findByRole('button', { name: t('ai.composer.remoteSecurity.sudoBlocked') });
    await user.click(otherProfileTrigger);
    expect(
      await screen.findByText(t('connection.security.sudoOtherProfileHint', { profile: 'Prod Elevated' })),
    ).toBeInTheDocument();
    second.unmount();

    useAiSettingsStore.setState({ initialized: true, agentSandboxEnabled: false });
    vi.spyOn(tauri, 'invokeGetProfileSandbox').mockResolvedValue({
      binding: 'profile-6',
      policy: { mode: 'guardedOps', workspace: '/srv/app' },
    });
    vi.spyOn(tauri, 'invokeGetProfileSudoPolicy').mockResolvedValue({
      profileBinding: 'profile-6',
      host: '10.0.0.7',
      port: 22,
      username: 'ops',
      revision: null,
      runner: null,
      operations: [],
    });
    render(
      <RemoteHostSecurityPopover
        profile={makeProfile({ id: 'profile-6', host: '10.0.0.7', username: 'ops', sandboxMode: 'guardedOps' })}
        disabled={false}
      />,
    );
    const activeTrigger = await screen.findByRole('button', {
      name: t('connection.sandbox.badge.guardedOps'),
    });
    await user.click(activeTrigger);
    expect(await screen.findByText('/srv/app')).toBeInTheDocument();
  });

  it('renders a pre-emptive composer notice for locked sudo policy and syncs state after clearing', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');

    vi.spyOn(tauri, 'invokeGetProfileSandbox').mockResolvedValue({
      binding: 'profile-root',
      policy: null,
    });
    vi.spyOn(tauri, 'invokeGetProfileSudoPolicy').mockResolvedValue({
      profileBinding: 'profile-root',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      revision: 'rev-root',
      runner: null,
      operations: [
        {
          id: 'check-nginx',
          label: 'Check nginx',
          command: '/usr/sbin/nginx -t',
        },
      ],
    });

    const profile = makeProfile({
      id: 'profile-root',
      username: 'root',
      sandboxMode: undefined,
    });

    function Harness() {
      const security = useRemoteHostSecurity(profile, { profiles: [profile] });
      return (
        <>
          <RemoteHostSecurityNotice security={security} />
          <RemoteHostSecurityPopover profile={profile} disabled={false} security={security} />
        </>
      );
    }

    const user = userEvent.setup();
    render(<Harness />);

    const notice = await screen.findByRole('status');
    expect(notice).toHaveAttribute('data-slot', 'remote-security-blocked-notice');
    expect(notice).toHaveTextContent(t('connection.security.sudoRootBlockingHint'));

    await user.click(screen.getByRole('button', { name: t('connection.sudo.manage') }));
    expect(await screen.findByTestId('mock-sudo-dialog')).toHaveTextContent('sudo:profile-root');

    await user.click(screen.getByRole('button', { name: 'clear-mock-sudo' }));
    await waitFor(() => {
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole('button', { name: t('ai.composer.remoteSandbox.off') }),
    ).toBeInTheDocument();
  });

  it('targets the managing profile dialog when locked by another profile and does not show a blocking notice for active remote sandbox when local sandbox is off', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');

    const currentProfile = makeProfile({
      id: 'profile-current',
      name: 'Current Host',
      host: '10.0.0.8',
      username: 'ops',
      sandboxMode: undefined,
    });
    const managingProfile = makeProfile({
      id: 'profile-managing',
      name: 'Prod Elevated',
      host: '10.0.0.8',
      username: 'ops',
      sandboxMode: undefined,
    });

    vi.spyOn(tauri, 'invokeGetProfileSandbox').mockResolvedValue({
      binding: 'profile-current',
      policy: null,
    });
    vi.spyOn(tauri, 'invokeGetProfileSudoPolicy').mockResolvedValue({
      profileBinding: 'profile-current',
      host: '10.0.0.8',
      port: 22,
      username: 'ops',
      revision: null,
      runner: null,
      operations: [],
      managedByOtherProfile: 'Prod Elevated',
    });

    function ManagedHarness() {
      const security = useRemoteHostSecurity(currentProfile, {
        profiles: [currentProfile, managingProfile],
      });
      return (
        <>
          <RemoteHostSecurityNotice security={security} />
          <RemoteHostSecurityPopover profile={currentProfile} disabled={false} security={security} />
        </>
      );
    }

    const user = userEvent.setup();
    const first = render(<ManagedHarness />);
    expect(await screen.findByRole('status')).toHaveTextContent(
      t('connection.security.sudoOtherProfileHint', { profile: 'Prod Elevated' }),
    );
    await user.click(screen.getByRole('button', { name: t('connection.sudo.manage') }));
    expect(await screen.findByTestId('mock-sudo-dialog')).toHaveTextContent('sudo:profile-managing');
    first.unmount();

    useAiSettingsStore.setState({ initialized: true, agentSandboxEnabled: false });
    const sandboxedProfile = makeProfile({
      id: 'profile-sandboxed',
      host: '10.0.0.9',
      username: 'ops',
      sandboxMode: 'guardedOps',
    });
    vi.spyOn(tauri, 'invokeGetProfileSudoPolicy').mockResolvedValue({
      profileBinding: 'profile-sandboxed',
      host: '10.0.0.9',
      port: 22,
      username: 'ops',
      revision: null,
      runner: null,
      operations: [],
    });

    function SandboxHarness() {
      const security = useRemoteHostSecurity(sandboxedProfile);
      return <RemoteHostSecurityNotice security={security} />;
    }

    render(<SandboxHarness />);
    await waitFor(() => {
      expect(tauri.invokeGetProfileSudoPolicy).toHaveBeenCalledWith('profile-sandboxed');
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
