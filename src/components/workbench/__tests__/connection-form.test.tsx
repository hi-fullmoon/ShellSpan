import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { ConnectionFormDrawer } from '../connection-form-drawer';
import type { ConnectionProfile } from '@/types';
import { useAppStore } from '@/stores/appStore';
import { useTerminalStore } from '@/stores/terminalStore';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

const tauriMocks = vi.hoisted(() => ({
  cancelPreflight: vi.fn(() => Promise.resolve()),
  getSystemOpenSshStatus: vi.fn(() => Promise.resolve({
    available: true,
    binaryPath: '/usr/bin/ssh',
    version: 'OpenSSH_9.9p1',
    supportsControlMaster: true,
  })),
  getRemoteHelperStatus: vi.fn(() => Promise.resolve({
    state: 'notInstalled' as const,
    protocolVersion: 1,
    capabilities: [],
  })),
  deployRemoteHelper: vi.fn(() => Promise.resolve({
    state: 'ready' as const,
    protocolVersion: 1,
    version: '0.1.0',
    arch: 'x86_64',
    remotePath: '/root/.shellspan-server/helper/0.1.0-abc/shellspan-helper',
    capabilities: ['fs.search', 'proc.listen_ports', 'proc.health_snapshot'],
  })),
  uninstallRemoteHelper: vi.fn(() => Promise.resolve({
    state: 'notInstalled' as const,
    protocolVersion: 1,
    capabilities: [],
  })),
  pickPrivateKey: vi.fn<() => Promise<string | null>>(() => Promise.resolve(null)),
  preflight: vi.fn(() => Promise.resolve({
    operationId: 'connection-preflight-test',
    status: 'passed' as const,
    checkedAt: 1,
    steps: [],
  })),
  readTextFile: vi.fn(() => Promise.resolve('private-key-data')),
  trustHost: vi.fn(() => Promise.resolve()),
  getProfileSandbox: vi.fn(() => Promise.resolve({ binding: 'sandbox-binding', policy: null })),
  getProfileSudoPolicy: vi.fn(() => Promise.resolve({
    profileBinding: 'sudo-binding',
    host: '192.168.1.1',
    port: 22,
    username: 'root',
    revision: null,
    runner: null,
    operations: [],
  })),
  getProfileMemorySummary: vi.fn(() => Promise.resolve({
    profileId: 'p1',
    activeRuleCount: 0,
    activeFactCount: 0,
    staleCount: 0,
    pendingProposalCount: 0,
  })),
  getProfileApprovalRuleSummary: vi.fn(() => Promise.resolve({
    profileId: 'p1',
    allowedRuleCount: 0,
    totalHitCount: 0,
  })),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  buildRemoteConnectionRequest: (p: ConnectionProfile) => ({
    profileId: p.id,
    host: p.host,
    port: p.port,
    username: p.username,
    authMethod: p.authMethod,
    password: p.password,
    transportMode: p.transportMode ?? 'builtin',
    opensshAlias: p.opensshAlias,
    remoteHelperMode: p.remoteHelperMode ?? 'off',
  }),
  invokeCancelConnectionPreflight: tauriMocks.cancelPreflight,
  invokeGetSystemOpenSshStatus: tauriMocks.getSystemOpenSshStatus,
  invokeGetRemoteHelperStatus: tauriMocks.getRemoteHelperStatus,
  invokeDeployRemoteHelper: tauriMocks.deployRemoteHelper,
  invokeUninstallRemoteHelper: tauriMocks.uninstallRemoteHelper,
  invokePickPrivateKeyFile: tauriMocks.pickPrivateKey,
  invokePreflightConnection: tauriMocks.preflight,
  invokeReadTextFile: tauriMocks.readTextFile,
  invokeTrustHost: tauriMocks.trustHost,
  invokeGetProfileSandbox: tauriMocks.getProfileSandbox,
  invokeGetProfileSudoPolicy: tauriMocks.getProfileSudoPolicy,
  invokeProfileMemorySummary: tauriMocks.getProfileMemorySummary,
  invokeProfileApprovalRuleSummary: tauriMocks.getProfileApprovalRuleSummary,
  invokeListKeyCredentials: vi.fn(() => Promise.resolve([])),
}));

const profile: ConnectionProfile = {
  id: 'p1',
  name: 'My Server',
  host: '192.168.1.1',
  port: 22,
  username: 'root',
  authMethod: 'password',
  password: 'secret',
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

const noop = (): void => {};
const initialAppState = useAppStore.getState();
const initialTerminalState = useTerminalStore.getState();

describe('ConnectionFormDrawer', () => {
  beforeEach(() => {
    useAppStore.setState(initialAppState, true);
    useTerminalStore.setState(initialTerminalState, true);
    vi.clearAllMocks();
    tauriMocks.pickPrivateKey.mockResolvedValue(null);
    tauriMocks.readTextFile.mockResolvedValue('private-key-data');
  });

  it('fills an empty name from the host when the host loses focus', () => {
    render(<ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} />);

    const nameInput = screen.getByPlaceholderText('My Server');
    const hostInput = screen.getByPlaceholderText('192.168.1.1');
    fireEvent.change(hostInput, { target: { value: '  server.example.com  ' } });
    fireEvent.blur(hostInput);

    expect(nameInput).toHaveValue('server.example.com');
  });

  it('does not overwrite an existing name when the host loses focus', () => {
    render(<ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} />);

    const nameInput = screen.getByPlaceholderText('My Server');
    const hostInput = screen.getByPlaceholderText('192.168.1.1');
    fireEvent.change(nameInput, { target: { value: 'Production' } });
    fireEvent.change(hostInput, { target: { value: 'prod.example.com' } });
    fireEvent.blur(hostInput);

    expect(nameInput).toHaveValue('Production');
  });

  it('does not fill the name while editing an existing connection', () => {
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={noop}
        onConnect={noop}
        initial={{ ...profile, name: '' }}
      />,
    );

    const nameInput = screen.getByPlaceholderText('My Server');
    const hostInput = screen.getByPlaceholderText('192.168.1.1');
    fireEvent.blur(hostInput);

    expect(nameInput).toHaveValue('');
  });

  it('renders the form body as a constrained scrollable region', () => {
    render(<ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} />);

    const scrollArea = document.body.querySelector(
      '[data-slot="drawer-content"] > [data-slot="scroll-area"]',
    );
    expect(scrollArea).toBeInTheDocument();
    expect(scrollArea).toHaveClass('flex-1');
    expect(scrollArea).toHaveClass('min-h-0');

    const formBody = scrollArea?.querySelector('[data-slot="scroll-area-viewport"] > div');
    expect(formBody).toBeInTheDocument();
    expect(formBody).toHaveClass('flex-col');
    expect(formBody).toHaveClass('gap-5');
  });

  it('renders the auth method as a surface segmented toggle with the translated label', () => {
    render(<ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} />);

    const authGroup = screen.getByRole('group', { name: 'common.authMethod' });
    expect(authGroup).toHaveAttribute('data-variant', 'surface');
    expect(authGroup).toHaveClass('grid', 'h-8', 'w-full', 'grid-cols-3', 'rounded-lg');

    const unpressedItem = authGroup.querySelector(
      '[data-slot="toggle-group-item"][aria-pressed="false"]',
    );
    const pressedItem = authGroup.querySelector(
      '[data-slot="toggle-group-item"][aria-pressed="true"]',
    );
    expect(unpressedItem).toHaveClass('h-7', 'rounded-md', 'text-xs', 'bg-transparent');
    expect(pressedItem).toHaveClass('aria-pressed:bg-card', 'dark:aria-pressed:bg-app-button');
    expect(pressedItem).toHaveTextContent(/^connection\.form\.auth\.password$/);
  });

  it('renders the translated jump-host auth method label when enabled', () => {
    render(<ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} />);

    const jumpHostSwitch = screen.getByRole('switch', {
      name: 'connection.form.useJumpHost',
    });
    fireEvent.click(jumpHostSwitch);

    const authGroups = screen.getAllByRole('group', { name: 'common.authMethod' });
    expect(authGroups).toHaveLength(2);
    const pressedItem = authGroups[1].querySelector(
      '[data-slot="toggle-group-item"][aria-pressed="true"]',
    );
    expect(pressedItem).toHaveTextContent(/^connection\.form\.auth\.password$/);
  });

  it('resets form values when opening with a new profile', () => {
    const { rerender } = render(
      <ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} initial={profile} />,
    );

    const nameInput = document.body.querySelector('[data-slot="input"]') as HTMLInputElement;
    expect(nameInput.value).toBe('My Server');

    fireEvent.change(nameInput, { target: { value: 'Changed' } });
    expect(nameInput.value).toBe('Changed');

    const nextProfile: ConnectionProfile = { ...profile, id: 'p2', name: 'Other Server' };
    rerender(
      <ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} initial={nextProfile} />,
    );

    expect(nameInput.value).toBe('Other Server');
  });

  it('requires a password when password auth is selected', () => {
    const onSubmit = vi.fn();
    const storedProfile: ConnectionProfile = {
      ...profile,
      password: undefined,
    };
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={onSubmit}
        onConnect={noop}
        initial={storedProfile}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'connection.form.saveAndConnect' }));

    expect(onSubmit).not.toHaveBeenCalled();
    expect(
      screen.getByText('connection.form.validation.passwordRequired'),
    ).toBeInTheDocument();
  });

  it('focuses the first invalid field after validation fails', async () => {
    render(<ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} />);

    const usernameInput = screen.getByLabelText('common.username');
    usernameInput.focus();
    expect(usernameInput).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'connection.form.saveAndConnect' }));

    const nameInput = screen.getByLabelText('common.name');
    await waitFor(() => expect(nameInput).toHaveFocus());
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    expect(nameInput).toHaveAttribute('aria-describedby', 'connection-name-error');
    expect(screen.getByText('connection.form.validation.nameRequired')).toHaveAttribute(
      'role',
      'alert',
    );
  });

  it('focuses the password field when it is the only validation error', async () => {
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={noop}
        onConnect={noop}
        initial={{ ...profile, password: undefined }}
      />,
    );

    const nameInput = screen.getByLabelText('common.name');
    await waitFor(() => expect(nameInput).toHaveFocus());
    const usernameInput = screen.getByLabelText('common.username');
    usernameInput.focus();
    expect(usernameInput).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'connection.form.saveAndConnect' }));

    const passwordInput = screen.getByLabelText('common.password');
    await waitFor(() => expect(passwordInput).toHaveFocus());
    expect(passwordInput).toHaveAttribute('aria-invalid', 'true');
  });

  it('toggles password visibility without changing its value', () => {
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={noop}
        onConnect={noop}
        initial={profile}
      />,
    );

    const passwordInput = screen.getByLabelText('common.password');
    const showButton = screen.getByRole('button', { name: 'common.showPassword' });

    expect(passwordInput).toHaveAttribute('type', 'password');
    expect(passwordInput).toHaveAttribute('autocomplete', 'new-password');
    expect(passwordInput).toHaveValue('secret');
    expect(showButton).toHaveAttribute('aria-pressed', 'false');
    expect(passwordInput).toHaveClass('h-9');
    expect(showButton).toHaveAttribute('data-size', 'icon-sm');
    expect(showButton).toHaveClass('size-8');
    expect(showButton).not.toHaveClass('border-l-0');
    expect(passwordInput).not.toHaveClass('rounded-r-none');

    fireEvent.click(showButton);

    expect(passwordInput).toHaveAttribute('type', 'text');
    expect(passwordInput).toHaveValue('secret');
    const hideButton = screen.getByRole('button', { name: 'common.hidePassword' });
    expect(hideButton).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(hideButton);

    expect(passwordInput).toHaveAttribute('type', 'password');
    expect(passwordInput).toHaveValue('secret');
  });

  it('preserves password when toggling auth method away and back', () => {
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={noop}
        onConnect={noop}
        initial={profile}
      />,
    );

    const authItems = document.body.querySelectorAll(
      '[data-slot="toggle-group-item"]',
    );
    const keyItem = Array.from(authItems).find(
      (item) => item.textContent === 'connection.form.auth.key',
    );
    const passwordItem = Array.from(authItems).find(
      (item) => item.textContent === 'connection.form.auth.password',
    );

    fireEvent.click(keyItem!);
    fireEvent.click(passwordItem!);

    const passwordInput = document.body.querySelector(
      'input[type="password"]',
    ) as HTMLInputElement;
    expect(passwordInput.value).toBe('secret');
  });

  it('calls onConnect instead of onSubmit when save and connect is clicked', async () => {
    const onSubmit = vi.fn();
    const onConnect = vi.fn();
    const onClose = vi.fn();
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={onClose}
        onSubmit={onSubmit}
        onConnect={onConnect}
        initial={profile}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'connection.form.saveAndConnect' }));

    expect(useAppStore.getState().activeSection).toBe('terminal');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      title: 'My Server',
      host: '192.168.1.1',
      username: 'root',
      pendingConnection: true,
    });
    await waitFor(() => {
      expect(onConnect).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'My Server' }),
        expect.any(String),
      );
    });
    await waitFor(() => {
      expect(useTerminalStore.getState().sessions).toHaveLength(0);
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('closes the controlled drawer before the connection finishes', async () => {
    const onConnect = vi.fn(() => new Promise<void>(() => {}));

    const ControlledDrawer = (): React.ReactElement => {
      const [open, setOpen] = useState(true);
      return (
        <ConnectionFormDrawer
          open={open}
          onClose={() => setOpen(false)}
          onSubmit={noop}
          onConnect={onConnect}
          initial={profile}
        />
      );
    };

    render(<ControlledDrawer />);

    fireEvent.click(screen.getByRole('button', { name: 'connection.form.saveAndConnect' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it('uses save as the primary action while editing', async () => {
    const onSubmit = vi.fn();
    const onConnect = vi.fn();
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={() => {}}
        onSubmit={onSubmit}
        onConnect={onConnect}
        initial={profile}
      />,
    );

    const saveButton = screen.getByRole('button', { name: 'common.save' });
    const connectButton = screen.getByRole('button', { name: 'connection.form.saveAndConnect' });
    expect(saveButton).toHaveClass('bg-app-button');
    expect(connectButton).toHaveClass('border');
    expect(connectButton.compareDocumentPosition(saveButton)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'My Server' }),
      );
    });
    expect(onConnect).not.toHaveBeenCalled();
  });

  it('uses save and connect as the primary action while creating', () => {
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={noop}
        onConnect={noop}
      />,
    );

    const saveButton = screen.getByRole('button', { name: 'common.save' });
    const connectButton = screen.getByRole('button', { name: 'connection.form.saveAndConnect' });
    expect(saveButton).toHaveClass('h-8');
    expect(connectButton).toHaveClass('h-8');
    expect(saveButton).toHaveClass('border');
    expect(connectButton).toHaveClass('bg-app-button');
    expect(saveButton.compareDocumentPosition(connectButton)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('submits only once when the primary action is clicked repeatedly', async () => {
    const onConnect = vi.fn(() => new Promise<void>(() => {}));
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={() => {}}
        onSubmit={() => {}}
        onConnect={onConnect}
        initial={profile}
      />,
    );

    const connectButton = screen.getByRole('button', { name: 'connection.form.saveAndConnect' });
    fireEvent.click(connectButton);
    fireEvent.click(connectButton);

    await waitFor(() => {
      expect(onConnect).toHaveBeenCalledTimes(1);
    });
    expect(connectButton).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'common.save' }),
    ).toBeDisabled();
  });

  it('preflights a private-key file without saving or connecting the profile', async () => {
    const onSubmit = vi.fn();
    const onConnect = vi.fn();
    tauriMocks.pickPrivateKey.mockResolvedValue('C:\\keys\\id_ed25519');
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={onSubmit}
        onConnect={onConnect}
        initial={profile}
      />,
    );

    const keyToggle = Array.from(
      document.body.querySelectorAll('[data-slot="toggle-group-item"]'),
    ).find((item) => item.textContent === 'connection.form.auth.key');
    fireEvent.click(keyToggle!);
    fireEvent.click(screen.getByRole('button', { name: 'connection.form.browse' }));

    await waitFor(() => expect(tauriMocks.pickPrivateKey).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'connection.preflight.action' }));

    await waitFor(() => expect(tauriMocks.preflight).toHaveBeenCalledTimes(1));
    expect(tauriMocks.readTextFile).toHaveBeenCalledWith('C:\\keys\\id_ed25519');
    expect(tauriMocks.preflight).toHaveBeenCalledWith(expect.objectContaining({
      host: profile.host,
      authMethod: 'key',
      privateKeyData: 'private-key-data',
      keychainKeyId: undefined,
    }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onConnect).not.toHaveBeenCalled();
  });

  it('renders auto, password, and key options in the auth method toggle', () => {
    render(<ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} />);

    const authGroup = screen.getByRole('group', { name: 'common.authMethod' });
    expect(authGroup).toHaveClass('grid', 'grid-cols-3');

    const labels = Array.from(
      authGroup.querySelectorAll('[data-slot="toggle-group-item"]'),
    ).map((item) => item.textContent);
    expect(labels).toEqual([
      'connection.form.auth.auto',
      'connection.form.auth.password',
      'connection.form.auth.key',
    ]);

    const autoButton = Array.from(
      authGroup.querySelectorAll('[data-slot="toggle-group-item"]'),
    ).find((item) => item.textContent === 'connection.form.auth.auto') as HTMLElement;
    fireEvent.click(autoButton);
    expect(screen.getByText('connection.form.auth.autoHint')).toBeInTheDocument();
  });

  it('hides Agent security tabs when creating a new connection and isolates them into a dedicated tab when editing', async () => {
    const { rerender } = render(
      <ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} />,
    );

    expect(screen.queryByRole('tab', { name: 'connection.form.tab.agentSecurity' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'connection.sandbox.manage' })).not.toBeInTheDocument();

    rerender(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={noop}
        onConnect={noop}
        initial={profile}
      />,
    );

    // Default tab keeps SSH form clean without Agent security triggers inline
    const tabList = screen.getByRole('tablist');
    const generalTab = screen.getByRole('tab', { name: 'connection.form.tab.general' });
    const agentSecurityTab = screen.getByRole('tab', { name: 'connection.form.tab.agentSecurity' });
    expect(tabList).toHaveClass('items-stretch', 'bg-foreground/[0.04]', 'dark:bg-black/15');
    expect(tabList).not.toHaveClass('border');
    expect(generalTab).toHaveClass('h-full', 'py-0', 'data-active:bg-card');
    expect(agentSecurityTab).toHaveClass('h-full', 'py-0', 'data-active:bg-card');
    expect(generalTab.querySelector('svg')).toBeNull();
    expect(agentSecurityTab.querySelector('svg')).toBeNull();
    expect(generalTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('button', { name: 'connection.sandbox.manage' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'connection.sudo.manage' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'connection.form.tab.agentSecurity' }));

    expect(await screen.findByRole('button', { name: 'connection.sandbox.manage' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'connection.sudo.manage' })).toBeEnabled();
    expect(screen.getByTestId('connection-security-root-hint')).toBeInTheDocument();
  });

  it('opens directly on the Agent Security tab when initialTab is agentSecurity', async () => {
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={noop}
        onConnect={noop}
        initial={profile}
        initialTab="agentSecurity"
      />,
    );

    expect(screen.getByRole('tab', { name: 'connection.form.tab.agentSecurity' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByTestId('connection-security-sandbox-card')).toBeInTheDocument();
    expect(screen.getByTestId('connection-security-sudo-card')).toBeInTheDocument();
  });

  it('guards Agent security actions when connection fields are unsaved and keeps drawer open on inline save', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <ConnectionFormDrawer
        open={true}
        onClose={onClose}
        onSubmit={onSubmit}
        onConnect={noop}
        initial={profile}
      />,
    );

    fireEvent.change(screen.getByLabelText('common.host'), { target: { value: '10.10.10.20' } });
    fireEvent.click(screen.getByRole('tab', { name: 'connection.form.tab.agentSecurity' }));

    expect(await screen.findByTestId('connection-security-unsaved-alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'connection.sandbox.manage' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'connection.sudo.manage' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'connection.security.saveConnectionFirst' }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ host: '10.10.10.20' }));
    });
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByTestId('connection-security-unsaved-alert')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'connection.sandbox.manage' })).toBeEnabled();
    });
  });

  it('renders a disabled select control instead of a dashed box when no keychain keys are saved', () => {
    render(<ConnectionFormDrawer open={true} onClose={noop} onSubmit={noop} onConnect={noop} />);

    fireEvent.click(screen.getByRole('button', { name: 'connection.form.auth.key' }));

    const keySelect = screen.getByRole('combobox', { name: 'common.keychainKey' });
    expect(keySelect).toBeDisabled();
    expect(keySelect).toHaveAttribute('id', 'connection-keychain-key');
    expect(keySelect).toHaveClass('rounded-md', 'bg-muted/50');
    expect(keySelect).not.toHaveClass('border-dashed');
    expect(keySelect).toHaveTextContent('connection.form.noKeychainKeys');
  });

  it('supports switching to System OpenSSH transport, validates alias safety, and submits without password', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ConnectionFormDrawer open={true} onClose={noop} onSubmit={onSubmit} onConnect={noop} />);

    fireEvent.change(screen.getByLabelText('common.name'), { target: { value: 'Corp Bastion' } });
    fireEvent.click(screen.getByRole('button', { name: 'connection.form.transport.systemOpenSsh' }));

    const statusAvailable = await screen.findByText('connection.form.transport.statusAvailable');
    expect(statusAvailable).toBeInTheDocument();
    expect(statusAvailable).toHaveAttribute('data-slot', 'field-description');
    expect(statusAvailable).toHaveClass('wrap-anywhere');
    expect(statusAvailable.closest('[data-slot="alert"]')).toBeNull();
    expect(screen.getByText('connection.form.transport.authDelegatedHint')).toBeInTheDocument();

    const aliasInput = screen.getByLabelText('connection.form.transport.opensshAlias');
    expect(statusAvailable.compareDocumentPosition(aliasInput) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.change(aliasInput, { target: { value: '-oProxyCommand=evil' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    expect(await screen.findByText('connection.form.validation.opensshAliasInvalid')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.change(aliasInput, { target: { value: 'corp-bastion' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Corp Bastion',
        host: 'corp-bastion',
        transportMode: 'systemOpenSsh',
        opensshAlias: 'corp-bastion',
        authMethod: 'auto',
      }));
    });
  });

  it('disables Bubblewrap sandbox configuration with an explicit notice when editing a System OpenSSH profile', async () => {
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={noop}
        onConnect={noop}
        initial={{ ...profile, transportMode: 'systemOpenSsh', opensshAlias: 'corp-bastion' }}
        initialTab="agentSecurity"
      />,
    );

    expect(await screen.findByTestId('connection-security-sandbox-openssh-alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'connection.sandbox.manage' })).toBeDisabled();
  });

  it('persists the managed tmux persistent session toggle when enabled', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={onSubmit}
        onConnect={noop}
        initial={profile}
      />,
    );

    const persistentSwitch = screen.getByRole('switch', {
      name: 'connection.form.transport.persistentSession',
    });
    expect(persistentSwitch).not.toBeChecked();
    fireEvent.click(persistentSwitch);
    expect(persistentSwitch).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        persistentSession: true,
      }));
    });
  });

  it('hides jump host controls and omits jumpHost when System OpenSSH uses an OpenSSH alias', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={onSubmit}
        onConnect={noop}
        initial={{
          ...profile,
          transportMode: 'systemOpenSsh',
          opensshAlias: 'corp-bastion',
          jumpHost: {
            host: 'old-bastion.internal',
            port: 22,
            username: 'ops',
            authMethod: 'auto',
          },
        }}
      />,
    );

    expect(screen.getByText('connection.form.transport.jumpHostDelegatedHint')).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'connection.form.useJumpHost' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    const submitted = onSubmit.mock.calls[0]?.[0];
    expect(submitted?.jumpHost).toBeUndefined();
    expect(submitted?.opensshAlias).toBe('corp-bastion');
  });

  it('persists remoteHelperMode and requires explicit confirmation before deploying or uninstalling', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ConnectionFormDrawer
        open={true}
        onClose={noop}
        onSubmit={onSubmit}
        onConnect={noop}
        initial={profile}
      />,
    );

    const helperSwitch = screen.getByRole('switch', {
      name: 'connection.form.transport.remoteHelper',
    });
    expect(helperSwitch).not.toBeChecked();
    fireEvent.click(helperSwitch);
    expect(helperSwitch).toBeChecked();

    const checkButton = screen.getByRole('button', { name: 'connection.form.transport.remoteHelperCheck' });
    const deployButton = screen.getByRole('button', { name: 'connection.form.transport.remoteHelperDeploy' });
    expect(checkButton).toHaveAttribute('data-variant', 'soft');
    expect(checkButton).toHaveClass('h-8', 'rounded-lg');
    expect(deployButton).toHaveAttribute('data-variant', 'soft');
    expect(deployButton).toHaveClass('h-8', 'rounded-lg');

    fireEvent.click(deployButton);
    expect(await screen.findByText('connection.form.transport.remoteHelperDeployTitle')).toBeInTheDocument();
    expect(tauriMocks.deployRemoteHelper).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'connection.form.transport.remoteHelperDeployConfirm' }));
    await waitFor(() => {
      expect(tauriMocks.deployRemoteHelper).toHaveBeenCalledTimes(1);
    });
    const readyStatus = await screen.findByText('connection.form.transport.remoteHelperStatusReady');
    expect(readyStatus).toBeInTheDocument();
    expect(readyStatus).toHaveAttribute('data-slot', 'field-description');
    expect(readyStatus).toHaveClass('wrap-anywhere');
    expect(readyStatus.closest('[data-slot="alert"]')).toBeNull();
    const uninstallButton = screen.getByRole('button', { name: 'connection.form.transport.remoteHelperUninstall' });
    expect(uninstallButton).toBeInTheDocument();
    expect(uninstallButton).toHaveAttribute('data-variant', 'destructiveSoft');
    expect(uninstallButton).toHaveClass('h-8', 'rounded-lg');

    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        remoteHelperMode: 'enabled',
      }));
    });
  });
});
