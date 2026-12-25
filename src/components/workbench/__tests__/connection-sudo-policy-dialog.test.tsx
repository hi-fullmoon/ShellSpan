import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionSudoPolicyDialog } from '../connection-sudo-policy-dialog';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const tauriMocks = vi.hoisted(() => ({
  getPolicy: vi.fn(),
  savePolicy: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', async (original) => ({
  ...await original<typeof import('@/lib/ipc/tauri')>(),
  invokeGetProfileSudoPolicy: tauriMocks.getPolicy,
  invokeSaveProfileSudoPolicy: tauriMocks.savePolicy,
}));

describe('ConnectionSudoPolicyDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tauriMocks.getPolicy.mockResolvedValue({
      profileBinding: 'binding',
      host: '175.178.66.45',
      port: 22,
      username: 'ops',
      revision: null,
      runner: null,
      operations: [],
    });
    tauriMocks.savePolicy.mockResolvedValue(undefined);
  });

  it('renders localized placeholders for restricted runner and operation inputs', async () => {
    render(<ConnectionSudoPolicyDialog profileId="profile-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));
    const runnerSwitch = await screen.findByRole('switch', { name: 'connection.sudo.runnerEnabled' });
    fireEvent.click(runnerSwitch);

    expect(screen.getByLabelText('connection.sudo.runnerPort')).toHaveAttribute(
      'placeholder',
      'connection.sudo.runnerPortPlaceholder',
    );
    expect(screen.getByLabelText('connection.sudo.runnerUser')).toHaveAttribute(
      'placeholder',
      'connection.sudo.runnerUserPlaceholder',
    );
    expect(screen.getByLabelText('connection.sudo.runnerKey')).toHaveAttribute(
      'placeholder',
      'connection.sudo.runnerKeyPlaceholder',
    );

    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.add' }));

    expect(screen.getByLabelText('connection.sudo.field.id')).toHaveAttribute(
      'placeholder',
      'connection.sudo.field.idPlaceholder',
    );
    expect(screen.getByLabelText('connection.sudo.field.label')).toHaveAttribute(
      'placeholder',
      'connection.sudo.field.labelPlaceholder',
    );
    expect(screen.getByLabelText('connection.sudo.field.command')).toHaveAttribute(
      'placeholder',
      'connection.sudo.field.commandPlaceholder',
    );
  });

  it('inserts quick templates and shows warning banner with quick recovery actions until runner is enabled', async () => {
    render(<ConnectionSudoPolicyDialog profileId="profile-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));
    fireEvent.click(await screen.findByRole('button', { name: 'connection.sudo.preset.nginxTest' }));

    expect(screen.getByLabelText('connection.sudo.field.label')).toHaveValue('connection.sudo.preset.nginxTest');
    expect(screen.getByLabelText('connection.sudo.field.command')).toHaveValue('/usr/sbin/nginx -t');
    expect(screen.getByLabelText('connection.sudo.field.id')).toHaveValue('check-nginx');

    const warningBanner = screen.getByTestId('connection-sudo-runner-draft-notice');
    expect(warningBanner).toHaveAttribute('role', 'alert');
    expect(warningBanner).toHaveTextContent('connection.sudo.runnerDraftBlockedTitle');
    expect(warningBanner).toHaveTextContent('connection.sudo.runnerDraftHint');
    expect(warningBanner.querySelector('[data-slot="alert-description"]')).not.toHaveClass('text-pretty', 'text-balance');

    const runnerCard = screen.getByTestId('connection-sudo-runner-card');
    const operationsCard = screen.getByTestId('connection-sudo-operations-card');
    expect(
      Boolean(runnerCard.compareDocumentPosition(operationsCard) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(runnerCard.querySelector('[data-slot="card-content"]')).toBeNull();

    expect(screen.getByRole('button', { name: 'connection.sudo.enableRunner' }).querySelector('svg')).toBeNull();
    expect(screen.getByRole('button', { name: 'connection.sudo.clearAll' }).querySelector('svg')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.enableRunner' }));
    expect(screen.getByRole('switch', { name: 'connection.sudo.runnerEnabled' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByTestId('connection-sudo-runner-draft-notice')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByLabelText('connection.sudo.runnerPort')).toHaveFocus();
    });
  });

  it('allows one-click clearing of saved draft operations from the warning banner to restore normal Agent tools', async () => {
    tauriMocks.getPolicy.mockResolvedValueOnce({
      profileBinding: 'binding',
      host: '175.178.66.45',
      port: 22,
      username: 'admin',
      revision: 2,
      runner: null,
      operations: [
        { id: 'check-service', label: '查看服务状态', command: '/usr/bin/systemctl status nginx' },
      ],
    });

    render(<ConnectionSudoPolicyDialog profileId="profile-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));

    const warningBanner = await screen.findByTestId('connection-sudo-runner-draft-notice');
    expect(warningBanner).toHaveTextContent('connection.sudo.runnerDraftBlockedTitle');

    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.clearAll' }));
    expect(screen.queryByTestId('connection-sudo-runner-draft-notice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('connection-sudo-operations-list')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => {
      expect(tauriMocks.savePolicy).toHaveBeenCalledWith(
        'profile-1',
        expect.objectContaining({
          runner: null,
          operations: [],
        }),
      );
    });
  });

  it('auto-generates operation IDs from label or command and shows inline validation errors', async () => {
    render(<ConnectionSudoPolicyDialog profileId="profile-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));
    fireEvent.click(await screen.findByRole('button', { name: 'connection.sudo.add' }));

    const labelInput = screen.getByLabelText('connection.sudo.field.label');
    const commandInput = screen.getByLabelText('connection.sudo.field.command');
    const idInput = screen.getByLabelText('connection.sudo.field.id');

    fireEvent.change(labelInput, { target: { value: 'Restart API Service' } });
    expect(idInput).toHaveValue('restart-api-service');

    fireEvent.change(commandInput, { target: { value: 'sudo /usr/bin/systemctl restart api' } });
    expect(screen.getByText('connection.sudo.inline.commandAbsolute')).toBeInTheDocument();

    fireEvent.change(commandInput, { target: { value: '/usr/bin/sudo /usr/bin/systemctl restart api' } });
    expect(screen.getByText('connection.sudo.inline.commandNoSudo')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    expect(tauriMocks.savePolicy).not.toHaveBeenCalled();

    fireEvent.change(commandInput, { target: { value: '/usr/bin/systemctl restart api' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      expect(tauriMocks.savePolicy).toHaveBeenCalledWith(
        'profile-1',
        expect.objectContaining({
          operations: [{
            id: 'restart-api-service',
            label: 'Restart API Service',
            command: '/usr/bin/systemctl restart api',
          }],
        }),
      );
    });
  });

  it('explains why runner cannot be enabled on a root profile and disables adding operations', async () => {
    tauriMocks.getPolicy.mockResolvedValueOnce({
      profileBinding: 'binding',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      revision: null,
      runner: null,
      operations: [],
    });

    render(<ConnectionSudoPolicyDialog profileId="profile-root" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));

    const rootNotice = await screen.findByTestId('connection-sudo-root-notice');
    expect(rootNotice).toHaveTextContent('connection.sudo.rootProfileUnsupported');
    expect(rootNotice).toHaveAttribute('data-size', 'sm');
    expect(rootNotice).toHaveAttribute('data-surface', 'plain');
    expect(rootNotice).toHaveClass('border-0', 'bg-transparent', 'px-0', 'py-0.5');
    expect(rootNotice).not.toHaveClass('py-2.5');
    expect(screen.getByRole('switch', { name: 'connection.sudo.runnerEnabled' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'connection.sudo.add' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'connection.sudo.preset.nginxTest' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();
  });

  it('warns and allows clearing legacy saved operations on a root profile before saving', async () => {
    tauriMocks.getPolicy.mockResolvedValueOnce({
      profileBinding: 'binding',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      revision: 'rev-1',
      runner: null,
      operations: [
        { id: 'check-nginx', label: 'Test Nginx config', command: '/usr/sbin/nginx -t' },
      ],
    });

    render(<ConnectionSudoPolicyDialog profileId="profile-root" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));

    const alert = await screen.findByTestId('connection-sudo-root-operations-alert');
    expect(alert).toHaveTextContent('connection.sudo.rootOperationsBlockedTitle');
    expect(alert).toHaveTextContent('connection.sudo.rootOperationsBlocked');
    expect(alert.querySelector('[data-slot="alert-description"]')).not.toHaveClass('text-pretty', 'text-balance');
    expect(alert.className).toContain('text-foreground');
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();

    const clearAllButton = screen.getByRole('button', { name: 'connection.sudo.clearAll' });
    expect(clearAllButton).toHaveAttribute('data-variant', 'soft');
    expect(clearAllButton.className).toContain('h-6');
    expect(clearAllButton.className).toContain('gap-1');
    expect(clearAllButton.className).toContain('bg-app-warning/15');
    expect(clearAllButton.className).toContain('text-app-warning');

    fireEvent.click(clearAllButton);

    const saveButton = screen.getByRole('button', { name: 'common.save' });
    expect(saveButton).toBeEnabled();
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(tauriMocks.savePolicy).toHaveBeenCalledWith(
        'profile-root',
        expect.objectContaining({
          runner: null,
          operations: [],
        }),
      );
    });
  });

  it('validates runner port, username, and SHA256 fingerprint inline before saving', async () => {
    render(<ConnectionSudoPolicyDialog profileId="profile-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));

    const runnerSwitch = await screen.findByRole('switch', { name: 'connection.sudo.runnerEnabled' });
    fireEvent.click(runnerSwitch);

    fireEvent.change(screen.getByLabelText('connection.sudo.runnerPort'), { target: { value: '22' } });
    expect(screen.getByText('connection.sudo.inline.runnerSamePort:{"port":22}')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('connection.sudo.runnerUser'), { target: { value: 'root' } });
    expect(screen.getByText('connection.sudo.inline.runnerUserRoot')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('connection.sudo.runnerKey'), { target: { value: 'bad-key' } });
    expect(screen.getByText('connection.sudo.inline.runnerKeyInvalid')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    expect(tauriMocks.savePolicy).not.toHaveBeenCalled();
  });

  it('loads saved operations collapsed with summary previews and supports per-item and bulk toggle', async () => {
    tauriMocks.getPolicy.mockResolvedValueOnce({
      profileBinding: 'binding',
      host: '175.178.66.45',
      port: 22,
      username: 'ops',
      revision: 3,
      runner: null,
      operations: [
        { id: 'check-nginx', label: 'Test Nginx config', command: '/usr/sbin/nginx -t' },
        { id: 'reload-nginx', label: 'Reload Nginx', command: '/usr/sbin/nginx -s reload' },
        { id: 'check-service', label: 'Check service status', command: '/usr/bin/systemctl status nginx' },
      ],
    });

    render(<ConnectionSudoPolicyDialog profileId="profile-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));

    await screen.findByTestId('connection-sudo-operations-list');

    expect(screen.queryByLabelText('connection.sudo.field.label')).not.toBeInTheDocument();
    expect(screen.getByText('Test Nginx config')).toBeInTheDocument();
    expect(screen.getByText('check-nginx')).toBeInTheDocument();
    expect(screen.getByText('/usr/sbin/nginx -t')).toBeInTheDocument();
    expect(screen.getByText('Reload Nginx')).toBeInTheDocument();
    expect(screen.getByText('/usr/sbin/nginx -s reload')).toBeInTheDocument();

    const secondRow = screen.getByTestId('connection-sudo-operation-1');
    const secondTrigger = secondRow.querySelector('[data-slot="collapsible-trigger"]') as HTMLButtonElement;
    expect(secondTrigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(secondTrigger);
    expect(secondTrigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByLabelText('connection.sudo.field.label')).toHaveLength(1);
    expect(screen.getByLabelText('connection.sudo.field.label')).toHaveValue('Reload Nginx');
    expect(screen.getByLabelText('connection.sudo.field.command')).toHaveValue('/usr/sbin/nginx -s reload');

    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.collapseAll' }));
    expect(screen.queryByLabelText('connection.sudo.field.label')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.expandAll' }));
    expect(screen.getAllByLabelText('connection.sudo.field.label')).toHaveLength(3);
  });

  it('renders equal-height sm header actions with muted ghost toggle and soft add button', async () => {
    tauriMocks.getPolicy.mockResolvedValueOnce({
      profileBinding: 'binding',
      host: '175.178.66.45',
      port: 22,
      username: 'ops',
      revision: 3,
      runner: null,
      operations: [
        { id: 'check-nginx', label: 'Test Nginx config', command: '/usr/sbin/nginx -t' },
        { id: 'reload-nginx', label: 'Reload Nginx', command: '/usr/sbin/nginx -s reload' },
      ],
    });

    render(<ConnectionSudoPolicyDialog profileId="profile-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));

    await screen.findByTestId('connection-sudo-operations-list');

    const expandAllButton = screen.getByRole('button', { name: 'connection.sudo.expandAll' });
    const addButton = screen.getByRole('button', { name: 'connection.sudo.add' });

    expect(expandAllButton).toHaveAttribute('data-variant', 'ghost');
    expect(expandAllButton.className).toContain('h-8');
    expect(expandAllButton.className).toContain('text-muted-foreground');
    expect(expandAllButton.querySelector('svg')).toBeNull();

    expect(addButton).toHaveAttribute('data-variant', 'soft');
    expect(addButton.className).toContain('h-8');
    expect(addButton.querySelector('svg')).toBeNull();
  });

  it('auto-expands and focuses an invalid collapsed operation on save and badges errors when collapsed', async () => {
    render(<ConnectionSudoPolicyDialog profileId="profile-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));

    fireEvent.click(await screen.findByRole('button', { name: 'connection.sudo.add' }));
    fireEvent.change(screen.getByLabelText('connection.sudo.field.label'), { target: { value: 'Check DB' } });
    fireEvent.change(screen.getByLabelText('connection.sudo.field.command'), { target: { value: 'sudo /usr/bin/pg_isready' } });

    const firstRow = screen.getByTestId('connection-sudo-operation-0');
    const firstHeader = screen.getByTestId('connection-sudo-operation-header-0');
    expect(firstHeader.className).toContain('items-start');
    const firstTrigger = firstRow.querySelector('[data-slot="collapsible-trigger"]') as HTMLButtonElement;
    fireEvent.click(firstTrigger);

    expect(firstTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(firstHeader.className).toContain('items-start');
    expect(screen.getByText('connection.sudo.needsAttention')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    expect(tauriMocks.savePolicy).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(firstTrigger).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByLabelText('connection.sudo.field.command')).toHaveFocus();
    });
    expect(screen.getByText('connection.sudo.inline.commandAbsolute')).toBeInTheDocument();
  });

  it('warns when runner is enabled with zero operations or another profile holds the account lock', async () => {
    tauriMocks.getPolicy.mockResolvedValueOnce({
      profileBinding: 'binding',
      host: '175.178.66.45',
      port: 22,
      username: 'ops',
      revision: null,
      runner: null,
      operations: [],
      managedByOtherProfile: 'Prod Elevated',
    });

    render(<ConnectionSudoPolicyDialog profileId="profile-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));

    expect(await screen.findByTestId('connection-sudo-other-profile-alert')).toHaveTextContent(
      'connection.security.sudoOtherProfileHint:{"profile":"Prod Elevated"}',
    );

    fireEvent.click(screen.getByRole('switch', { name: 'connection.sudo.runnerEnabled' }));
    expect(screen.getByTestId('connection-sudo-runner-empty-alert')).toHaveTextContent(
      'connection.sudo.runnerEmptyWarning',
    );
  });

  it('ignores backdrop clicks while editing sudo policy settings and still allows Escape', async () => {
    render(<ConnectionSudoPolicyDialog profileId="profile-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));
    await screen.findByRole('switch', { name: 'connection.sudo.runnerEnabled' });

    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);

    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
