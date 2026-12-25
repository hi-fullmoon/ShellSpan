import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { Drawer, DrawerContent } from '@/components/ui/drawer';
import { useProfileStore } from '@/stores/profileStore';
import { ConnectionSandboxDialog } from '../connection-sandbox-dialog';
import type { ConnectionProfile, SandboxTestResult } from '@/types';

const mockConnect = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@/hooks/useConnectSession', () => ({
  useConnectSession: () => ({ connect: mockConnect }),
}));
vi.mock('@/hooks/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/ipc/tauri', async original => ({
  ...await original<typeof import('@/lib/ipc/tauri')>(),
  invokeCancelConnectionPreflight: vi.fn().mockResolvedValue(undefined),
  invokeGetProfileSandbox: vi.fn().mockResolvedValue({ binding: 'binding', policy: { mode: 'readOnly', workspace: '/srv/shellspan-workspaces/example' } }),
  invokeSaveProfileSandbox: vi.fn().mockResolvedValue(undefined),
  invokeDeployProfileSandbox: vi.fn(),
  invokeStageProfileSandboxDeployScript: vi.fn(),
  invokeCreateProfileSandboxWorkspace: vi.fn(),
  invokeTestProfileSandbox: vi.fn().mockResolvedValue({
    ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
    steps: [['bubblewrap', 'failed']], protocolVersion: null, passed: false,
    cancelled: false, packageMissing: true, installCommand: 'apk add bubblewrap',
  } satisfies SandboxTestResult),
}));

describe('sandbox installation copy', () => {
  it('shows confirmation on the install button without a success toast', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<ConnectionSandboxDialog profileId="profile" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const test = await screen.findByRole('button', { name: 'connection.sandbox.test' });
    expect(test).toHaveAttribute('data-variant', 'outline');
    expect(test).toHaveClass('h-8', 'px-2.5');
    await waitFor(() => expect(test).toBeEnabled());
    fireEvent.click(test);
    fireEvent.click(await screen.findByRole('button', { name: 'connection.sandbox.copyInstall' }));
    const copied = await screen.findByRole('button', { name: 'common.copied' });
    expect(copied.querySelector('.lucide-check')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('apk add bubblewrap');
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'connection.sandbox.retest' })).toBeEnabled();
  });

  it('shows and copies the L3 deployment guide script when executor test fails', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [['executorProtocol', 'failed']],
      protocolVersion: null,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
      deployScript: '#!/usr/bin/env bash\n# Subsystem shellspan-bwrap-v1',
    });

    render(<ConnectionSandboxDialog profileId="profile" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const test = await screen.findByRole('button', { name: 'connection.sandbox.test' });
    await waitFor(() => expect(test).toBeEnabled());
    fireEvent.click(test);

    const deployNow = await screen.findByTestId('connection-sandbox-deploy-now');
    const copyScript = screen.getByRole('button', { name: 'connection.sandbox.copyDeployScript' });
    const summary = screen.getByText('connection.sandbox.deployScriptSummary').closest('summary');
    const details = summary?.closest('details');
    const pre = details?.querySelector('pre');
    expect(details).toHaveClass('group');
    expect(details).not.toHaveClass('p-2');
    expect(summary).toHaveClass('list-none', 'gap-1', 'p-2');
    expect(summary?.querySelector('svg')).toHaveClass('lucide-chevron-right', 'group-open:rotate-90');
    expect(pre).toHaveClass('overflow-auto', 'px-2', 'pb-2');
    expect(deployNow.querySelector('svg')).toBeNull();
    expect(copyScript.querySelector('svg')).toBeNull();
    fireEvent.click(copyScript);
    expect(writeText).toHaveBeenCalledExactlyOnceWith('#!/usr/bin/env bash\n# Subsystem shellspan-bwrap-v1');
    await waitFor(() => expect(copyScript).toHaveAccessibleName('common.copied'));
    expect(copyScript.querySelector('svg')).toBeNull();
  });

  it('allows arbitrary safe absolute paths when configured in L1 clientReadOnly mode', async () => {
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: { mode: 'clientReadOnly', workspace: '/var/log/nginx' },
    });

    render(<ConnectionSandboxDialog profileId="profile" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const save = await screen.findByRole('button', { name: 'common.save' });
    await waitFor(() => expect(save).toBeEnabled());
    expect(screen.getByText('connection.sandbox.description')).toBeInTheDocument();
    expect(screen.getByText('connection.sandbox.workspaceHintClientReadOnly')).toBeInTheDocument();

    const input = screen.getByLabelText('connection.sandbox.workspaceReadOnly');
    fireEvent.change(input, { target: { value: '/var/log/../etc' } });
    expect(screen.getByRole('alert')).toHaveTextContent('connection.sandbox.workspaceInvalidClientReadOnly');
    expect(save).toBeDisabled();
  });

  it('shows inline validation error when an L3 Bubblewrap workspace path is outside /srv/shellspan-workspaces', async () => {
    render(<ConnectionSandboxDialog profileId="profile" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const input = await screen.findByLabelText('connection.sandbox.workspace');
    const save = screen.getByRole('button', { name: 'common.save' });
    await waitFor(() => expect(save).toBeEnabled());

    fireEvent.change(input, { target: { value: '/tmp/not-allowed' } });
    expect(screen.getByRole('alert')).toHaveTextContent('connection.sandbox.workspaceInvalid');
    expect(save).toBeDisabled();
  });

  it('confirms and runs online L3 deployment, then renders output and refreshed report', async () => {
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [['executorProtocol', 'failed']],
      protocolVersion: null,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
      deployScript: '#!/usr/bin/env bash\n# Subsystem shellspan-bwrap-v1',
    });
    vi.mocked(tauri.invokeDeployProfileSandbox).mockResolvedValueOnce({
      succeeded: true,
      rootRequired: false,
      cancelled: false,
      exitCode: 0,
      output: 'installed shellspan-bwrap-v1\n',
      report: {
        ssh: { operationId: 'deploy', status: 'passed', checkedAt: 0, steps: [] },
        steps: [['executorProtocol', 'passed']],
        protocolVersion: 1,
        passed: true,
        cancelled: false,
        packageMissing: false,
        installCommand: null,
      },
    });

    render(<ConnectionSandboxDialog profileId="profile" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const test = await screen.findByRole('button', { name: 'connection.sandbox.test' });
    await waitFor(() => expect(test).toBeEnabled());
    fireEvent.click(test);

    fireEvent.click(await screen.findByTestId('connection-sandbox-deploy-now'));
    fireEvent.click(await screen.findByRole('button', { name: 'connection.sandbox.deployConfirmAction' }));

    await waitFor(() => {
      expect(tauri.invokeDeployProfileSandbox).toHaveBeenCalledWith(
        'profile',
        'binding',
        { mode: 'readOnly', workspace: '/srv/shellspan-workspaces/example', strictL3: true },
        expect.stringMatching(/^sandbox-deploy-/),
      );
    });
    expect(await screen.findByTestId('connection-sandbox-deploy-result')).toHaveTextContent(
      'connection.sandbox.deploySuccess',
    );
    expect(screen.getByText(/installed shellspan-bwrap-v1/)).toBeInTheDocument();
  });

  it('renders completed-with-remaining-steps deployment result as a compact warning card with full-width scrollable log output', async () => {
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [['executorProtocol', 'failed']],
      protocolVersion: null,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
      deployScript: '#!/usr/bin/env bash\n# Subsystem shellspan-bwrap-v1',
    });
    vi.mocked(tauri.invokeDeployProfileSandbox).mockResolvedValueOnce({
      succeeded: false,
      rootRequired: false,
      cancelled: false,
      exitCode: 0,
      output: 'TencentOS Server 4 - BaseOS          231 kB/s | 4.1 kB     00:00\n',
      report: {
        ssh: { operationId: 'deploy', status: 'passed', checkedAt: 0, steps: [] },
        steps: [['executorProtocol', 'passed'], ['sandboxStart', 'failed']],
        protocolVersion: 1,
        passed: false,
        cancelled: false,
        packageMissing: false,
        installCommand: null,
      },
    });

    render(<ConnectionSandboxDialog profileId="profile" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const test = await screen.findByRole('button', { name: 'connection.sandbox.test' });
    await waitFor(() => expect(test).toBeEnabled());
    fireEvent.click(test);

    fireEvent.click(await screen.findByTestId('connection-sandbox-deploy-now'));
    fireEvent.click(await screen.findByRole('button', { name: 'connection.sandbox.deployConfirmAction' }));

    const resultAlert = await screen.findByTestId('connection-sandbox-deploy-result');
    expect(resultAlert).toHaveAttribute('data-size', 'sm');
    expect(resultAlert).toHaveAttribute('data-variant', 'warning');
    expect(resultAlert).toHaveClass('bg-card', 'border-border', 'overflow-hidden', 'p-0');
    expect(resultAlert).toHaveTextContent('connection.sandbox.deployFinishedCheckSteps');
    expect(resultAlert.querySelector('[data-slot="alert-description"]')).not.toHaveClass('text-pretty', 'text-balance');
    expect(resultAlert.querySelector('p')).toBeNull();

    const summary = screen.getByText('connection.sandbox.deployOutputSummary').closest('summary');
    expect(summary).toHaveClass('list-none', 'gap-1', 'px-3', 'py-2');
    expect(summary?.querySelector('svg')).not.toBeNull();

    const details = summary?.closest('details');
    expect(details).not.toHaveClass('p-2');
    const pre = details?.querySelector('pre');
    expect(pre).toHaveClass('overflow-auto', 'whitespace-pre');
    expect(pre).not.toHaveClass('break-all');
    const code = pre?.querySelector('code');
    expect(code).toHaveClass('px-3', 'py-2');
    expect(code).toHaveTextContent('TencentOS Server 4 - BaseOS 231 kB/s | 4.1 kB 00:00');
  });

  it('supports minimal 3-mode switching, lightweight arbitrary paths, comma-separated domains, guarded ops, and disable protection', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: null,
    });
    vi.mocked(tauri.invokeSaveProfileSandbox).mockResolvedValueOnce(undefined);

    render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const workspaceWriteRadio = await screen.findByRole('radio', { name: /connection\.sandbox\.mode\.workspaceWrite/ });
    await waitFor(() => expect(workspaceWriteRadio).toBeEnabled());

    // Selecting Sandbox Isolation defaults to lightweight Bubblewrap without auto-filling a fake path,
    // and clearly explains why Test/Save wait for a workspace path
    await user.click(workspaceWriteRadio);
    const input = await screen.findByLabelText('connection.sandbox.workspace');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', 'connection.sandbox.workspacePlaceholderLightweight');
    expect(screen.getByTestId('connection-sandbox-workspace-required')).toHaveTextContent(
      'connection.sandbox.workspaceRequiredHint',
    );
    const saveBtn = screen.getByRole('button', { name: 'common.save' });
    expect(saveBtn).toBeDisabled();
    expect(saveBtn).not.toHaveAttribute('title');
    fireEvent.focus(saveBtn.parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('connection.sandbox.workspaceRequiredHint');
    fireEvent.blur(saveBtn.parentElement!);
    expect(screen.getByTestId('connection-sandbox-network-section')).toBeInTheDocument();
    expect(screen.queryByTestId('connection-sandbox-l3-guide')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: '/opt/apps/order-api' } });
    expect(screen.queryByTestId('connection-sandbox-workspace-required')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common.save' })).toBeEnabled();

    // Switch network to allowlist via matching 2-column radio cards and enter comma-separated domains (EN + ZH commas, URL strip, dedupe)
    const blockedRadio = screen.getByRole('radio', { name: 'connection.sandbox.networkBlocked' });
    const allowlistRadio = screen.getByRole('radio', { name: 'connection.sandbox.networkAllowlist' });
    expect(blockedRadio).toHaveAttribute('aria-checked', 'true');
    expect(blockedRadio).toHaveClass('border-primary', 'bg-primary/5');
    expect(allowlistRadio).toHaveAttribute('aria-checked', 'false');
    await user.click(allowlistRadio);
    expect(allowlistRadio).toHaveAttribute('aria-checked', 'true');
    expect(allowlistRadio).toHaveClass('border-primary', 'bg-primary/5');
    expect(blockedRadio).toHaveAttribute('aria-checked', 'false');
    const domainsInput = screen.getByPlaceholderText('connection.sandbox.networkCustomPlaceholder');
    fireEvent.change(domainsInput, { target: { value: 'https://git.corp.internal, *.npmmirror.com，git.corp.internal' } });
    expect(screen.getByRole('button', { name: 'common.save' })).toBeEnabled();

    // Invalid domain disables Save and shows alert
    fireEvent.change(domainsInput, { target: { value: 'good.example.com, *.com' } });
    expect(screen.getByRole('alert')).toHaveTextContent('connection.sandbox.networkCustomInvalid');
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();

    // Fix domains and save lightweight policy
    fireEvent.change(domainsInput, { target: { value: 'git.corp.internal, *.npmmirror.com' } });
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => {
      expect(tauri.invokeSaveProfileSandbox).toHaveBeenCalledWith(
        'profile',
        'binding',
        {
          mode: 'workspaceWrite',
          workspace: '/opt/apps/order-api',
          strictL3: false,
          network: {
            mode: 'allowlist',
            includeDevRegistries: true,
            customDomains: ['git.corp.internal', '*.npmmirror.com'],
          },
        },
      );
    });
  });

  it('supports zero-config guardedOps and disabling protection from footer', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: null,
    });
    vi.mocked(tauri.invokeSaveProfileSandbox).mockResolvedValueOnce(undefined);

    render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const guardedRadio = await screen.findByRole('radio', { name: /connection\.sandbox\.mode\.guardedOps/ });
    await waitFor(() => expect(guardedRadio).toBeEnabled());

    await user.click(guardedRadio);
    expect(screen.getByText('connection.sandbox.description')).toBeInTheDocument();
    expect(screen.getByTestId('connection-sandbox-guarded-ops-note')).toBeInTheDocument();
    expect(screen.queryByLabelText('connection.sandbox.workspace')).not.toBeInTheDocument();

    // Every radio card keeps a fixed-size leading indicator so titles never shift horizontally
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(3);
    for (const radio of radios) {
      expect(radio.querySelector('[aria-hidden="true"]')).not.toBeNull();
    }

    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => {
      expect(tauri.invokeSaveProfileSandbox).toHaveBeenCalledWith(
        'profile',
        'binding',
        { mode: 'guardedOps', workspace: '' },
      );
    });
  });

  it('shows a clear pending-disable hint when turning off an active protection policy', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: { mode: 'guardedOps', workspace: '' },
    });
    vi.mocked(tauri.invokeSaveProfileSandbox).mockResolvedValueOnce(undefined);

    render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const disableBtn = await screen.findByTestId('connection-sandbox-disable-btn');
    await waitFor(() => expect(disableBtn).toBeEnabled());

    await user.click(disableBtn);
    expect(screen.getByTestId('connection-sandbox-pending-disable')).toHaveTextContent(
      'connection.sandbox.pendingDisableHint',
    );
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => {
      expect(tauri.invokeSaveProfileSandbox).toHaveBeenCalledWith('profile', 'binding', null);
    });
  });

  it('supports controlled open state without rendering a trigger button and notifies onSaved', async () => {
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeSaveProfileSandbox).mockResolvedValueOnce(undefined);
    const onOpenChange = vi.fn();
    const onSaved = vi.fn();

    render(
      <ConnectionSandboxDialog
        profileId="profile"
        open={true}
        onOpenChange={onOpenChange}
        renderTrigger={false}
        onSaved={onSaved}
      />,
    );

    expect(screen.queryByRole('button', { name: 'connection.sandbox.manage' })).not.toBeInTheDocument();
    const save = await screen.findByRole('button', { name: 'common.save' });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);

    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledWith({ mode: 'readOnly', workspace: '/srv/shellspan-workspaces/example', strictL3: true });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it('collapses passing SSH preflight checks inside the unified diagnostic report card so failing sandbox steps are immediately visible', async () => {
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: {
        operationId: 'test',
        status: 'passed',
        checkedAt: 0,
        steps: [
          { id: 'dns', status: 'passed', detail: 'Resolved', host: '10.0.0.1', port: 22, trustable: false },
          { id: 'tcp', status: 'passed', detail: 'Connected', host: '10.0.0.1', port: 22, trustable: false },
        ],
      },
      steps: [
        ['linux', 'passed'],
        ['bubblewrap', 'passed'],
        ['sandboxStart', 'passed'],
        ['workspaceRead', 'failed'],
      ],
      protocolVersion: null,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
    });

    render(<ConnectionSandboxDialog profileId="profile" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const testBtn = await screen.findByRole('button', { name: 'connection.sandbox.test' });
    await waitFor(() => expect(testBtn).toBeEnabled());
    fireEvent.click(testBtn);

    const card = await screen.findByTestId('connection-sandbox-report');
    expect(card).toHaveTextContent('connection.sandbox.report.workspaceUnavailable');
    expect(card).toHaveTextContent('connection.sandbox.reportSshSummary');
    expect(card).toHaveTextContent('connection.sandbox.step.workspaceRead');
    const sshStepBadges = card.querySelectorAll('ol li [data-slot="badge"]');
    expect(sshStepBadges).toHaveLength(2);
    for (const badge of sshStepBadges) {
      expect(badge).toHaveClass('h-4', 'px-1.5');
    }
  });

  it('offers confirmed workspace creation and mode-switch remediation when lightweight workspace is missing', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    const missingReport: SandboxTestResult = {
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [
        ['linux', 'passed'],
        ['bubblewrap', 'passed'],
        ['sandboxStart', 'passed'],
        ['workspaceRead', 'failed'],
        ['workspaceWrite', 'blocked'],
        ['networkIsolation', 'blocked'],
      ],
      protocolVersion: null,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
    };
    const passedReport: SandboxTestResult = {
      ssh: { operationId: 'create', status: 'passed', checkedAt: 0, steps: [] },
      steps: [
        ['linux', 'passed'],
        ['bubblewrap', 'passed'],
        ['sandboxStart', 'passed'],
        ['workspaceRead', 'passed'],
        ['workspaceWrite', 'passed'],
        ['networkIsolation', 'passed'],
      ],
      protocolVersion: null,
      passed: true,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
    };

    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: {
        mode: 'workspaceWrite',
        workspace: '/opt/apps/new-service',
        strictL3: false,
        network: { mode: 'blocked', includeDevRegistries: true, customDomains: [] },
      },
    });
    vi.mocked(tauri.invokeTestProfileSandbox)
      .mockResolvedValueOnce(missingReport)
      .mockResolvedValueOnce(missingReport);
    vi.mocked(tauri.invokeCreateProfileSandboxWorkspace).mockResolvedValueOnce(passedReport);

    render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const testBtn = await screen.findByRole('button', { name: 'connection.sandbox.test' });
    await waitFor(() => expect(testBtn).toBeEnabled());
    await user.click(testBtn);

    const remediation = await screen.findByTestId('connection-sandbox-workspace-remediation');
    expect(remediation).toHaveTextContent('connection.sandbox.workspaceMissingHint');

    // Confirm creating the remote workspace and re-testing
    await user.click(screen.getByTestId('connection-sandbox-create-workspace'));
    await user.click(await screen.findByRole('button', { name: 'connection.sandbox.createWorkspaceConfirmAction' }));
    await waitFor(() => {
      expect(tauri.invokeCreateProfileSandboxWorkspace).toHaveBeenCalledWith(
        'profile',
        'binding',
        {
          mode: 'workspaceWrite',
          workspace: '/opt/apps/new-service',
          strictL3: false,
          network: { mode: 'blocked', includeDevRegistries: true, customDomains: [] },
        },
        expect.stringMatching(/^sandbox-workspace-/),
      );
    });
    expect(await screen.findByTestId('connection-sandbox-report')).toHaveTextContent(
      'connection.sandbox.report.passed',
    );
    expect(toast.success).toHaveBeenCalledWith('connection.sandbox.workspaceCreated');

    // Re-run into missing state via Footer Re-check button and verify switching to Read-Only resets to /var/log and clears the stale report
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.retest' }));
    await screen.findByTestId('connection-sandbox-workspace-remediation');
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();
    await user.click(screen.getByTestId('connection-sandbox-switch-readonly'));
    expect(screen.queryByTestId('connection-sandbox-report')).not.toBeInTheDocument();
    expect(screen.getByLabelText('connection.sandbox.workspaceReadOnly')).toHaveValue('/var/log');
    expect(screen.getByRole('button', { name: 'common.save' })).toBeEnabled();
  });

  it('prevents enabling strict L3 on root profiles and guides switching legacy root L3 policies to lightweight or guarded mode', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');

    // Case 1: New root profile cannot toggle strict L3 on and sees an inline explanation
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: null,
      username: 'root',
    });

    const { unmount } = render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const workspaceWriteRadio = await screen.findByRole('radio', { name: /connection\.sandbox\.mode\.workspaceWrite/ });
    await waitFor(() => expect(workspaceWriteRadio).toBeEnabled());
    await user.click(workspaceWriteRadio);

    const strictL3Checkbox = screen.getByTestId('connection-sandbox-strict-l3');
    expect(strictL3Checkbox).toHaveAttribute('aria-disabled', 'true');
    expect(strictL3Checkbox).toHaveAttribute('aria-checked', 'false');
    await user.click(strictL3Checkbox);
    expect(strictL3Checkbox).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('connection-sandbox-l3-root-note')).toHaveTextContent(
      'connection.sandbox.strictL3RootDisabledHint',
    );
    unmount();

    // Case 2: Legacy saved strict L3 policy on a root profile shows a warning, disables Save, and offers one-click switch
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
      username: 'root',
    });

    render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const warning = await screen.findByTestId('connection-sandbox-l3-root-warning');
    expect(warning).toHaveTextContent('connection.sandbox.strictL3RootBlockedHint');
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();

    await user.click(screen.getByTestId('connection-sandbox-switch-lightweight-root'));
    expect(screen.queryByTestId('connection-sandbox-l3-root-warning')).not.toBeInTheDocument();
    expect(screen.getByTestId('connection-sandbox-network-section')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common.save' })).toBeEnabled();
  });

  it('renders structured sandboxStart failure reasons and quick-switch remediation for both L3 and lightweight modes', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');

    // L3 failure with rootfsIncomplete
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
      username: 'ops',
    });
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [
        ['executorProtocol', 'passed'],
        ['linux', 'passed'],
        ['bubblewrap', 'passed'],
        ['sandboxStart', 'failed'],
        ['workspaceRead', 'blocked'],
      ],
      protocolVersion: 1,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
      failureReason: 'rootfsIncomplete',
    });

    const { unmount } = render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const testBtn = await screen.findByRole('button', { name: 'connection.sandbox.test' });
    await waitFor(() => expect(testBtn).toBeEnabled());
    await user.click(testBtn);

    expect(await screen.findByTestId('connection-sandbox-failure-reason')).toHaveTextContent(
      'connection.sandbox.failureReason.rootfsIncomplete',
    );
    const l3Remediation = screen.getByTestId('connection-sandbox-start-remediation');
    expect(l3Remediation).toHaveTextContent('connection.sandbox.l3StartFailedRemediationHint');

    // Clicking switch-to-lightweight turns off strict L3 and clears the failed report
    await user.click(screen.getByTestId('connection-sandbox-switch-lightweight-remediation'));
    expect(screen.queryByTestId('connection-sandbox-report')).not.toBeInTheDocument();
    expect(screen.getByTestId('connection-sandbox-network-section')).toBeInTheDocument();
    unmount();

    // Lightweight Bubblewrap failure with userNamespaceUnavailable
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: {
        mode: 'workspaceWrite',
        workspace: '/opt/apps/api',
        strictL3: false,
        network: { mode: 'blocked', includeDevRegistries: true, customDomains: [] },
      },
      username: 'ops',
    });
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [
        ['linux', 'passed'],
        ['bubblewrap', 'passed'],
        ['sandboxStart', 'failed'],
        ['workspaceRead', 'blocked'],
      ],
      protocolVersion: null,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
      failureReason: 'userNamespaceUnavailable',
    });

    render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const lwTestBtn = await screen.findByRole('button', { name: 'connection.sandbox.test' });
    await waitFor(() => expect(lwTestBtn).toBeEnabled());
    await user.click(lwTestBtn);

    expect(await screen.findByTestId('connection-sandbox-failure-reason')).toHaveTextContent(
      'connection.sandbox.failureReason.userNamespaceUnavailable',
    );
    const lwRemediation = screen.getByTestId('connection-sandbox-start-remediation');
    expect(lwRemediation).toHaveTextContent('connection.sandbox.lightweightStartFailedRemediationHint');
    await user.click(screen.getByTestId('connection-sandbox-switch-guarded-remediation'));
    expect(screen.getByTestId('connection-sandbox-guarded-ops-note')).toBeInTheDocument();
  });

  it('dims parent drawer and sandbox dialog when deploy confirmation opens, demotes redeploy when executor is already installed, falls back sandboxStart failure reason, and hides synthetic rootRequired logs with inline terminal action', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    const previousProfiles = useProfileStore.getState().profiles;
    useProfileStore.setState({
      profiles: [{
        id: 'profile',
        name: 'Prod Box',
        host: '10.0.0.10',
        port: 22,
        username: 'ops',
        authMethod: 'key',
        createdAt: 0,
        updatedAt: 0,
      } satisfies ConnectionProfile],
    });

    try {
      vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
        binding: 'binding',
        policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
        username: 'ops',
      });
      vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
        ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
        steps: [
          ['executorProtocol', 'passed'],
          ['linux', 'passed'],
          ['bubblewrap', 'passed'],
          ['sandboxStart', 'failed'],
          ['workspaceRead', 'blocked'],
        ],
        protocolVersion: 1,
        passed: false,
        cancelled: false,
        packageMissing: false,
        installCommand: null,
        deployScript: '#!/usr/bin/env sh\n# Subsystem shellspan-bwrap-v1',
      });
      vi.mocked(tauri.invokeDeployProfileSandbox).mockResolvedValueOnce({
        succeeded: false,
        rootRequired: true,
        cancelled: false,
        exitCode: null,
        output: 'REMOTE_SANDBOX_ROOT_REQUIRED: root or passwordless sudo is required for one-click install; use Open Host Terminal instead.',
      });

      render(
        <Drawer open onOpenChange={() => {}}>
          <DrawerContent>
            <ConnectionSandboxDialog profileId="profile" />
          </DrawerContent>
        </Drawer>,
      );

      await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
      const testBtn = await screen.findByRole('button', { name: 'connection.sandbox.test' });
      await waitFor(() => expect(testBtn).toBeEnabled());
      await user.click(testBtn);

      // Fallback failure reason shown when sandboxStart fails without wire reason
      expect(await screen.findByTestId('connection-sandbox-failure-reason')).toHaveTextContent(
        'connection.sandbox.failureReason.sandboxLaunchFailed',
      );

      // Already-installed executor + bubblewrap demotes deploy CTA to outline "redeployNow" with accurate hint
      expect(screen.getByText('connection.sandbox.deployScriptHintInstalled')).toBeInTheDocument();
      const deployBtn = screen.getByTestId('connection-sandbox-deploy-now');
      expect(deployBtn).toHaveAttribute('data-variant', 'outline');
      expect(deployBtn).toHaveTextContent('connection.sandbox.redeployNow');

      // Opening nested ConfirmationDialog marks both parent DrawerContent and DialogContent with data-nested-dialog-open
      await user.click(deployBtn);
      expect(await screen.findByRole('alertdialog')).toBeInTheDocument();

      const drawerContent = document.querySelector<HTMLElement>('[data-slot="drawer-content"][data-nested-dialog-open]');
      expect(drawerContent).not.toBeNull();
      expect(drawerContent).toHaveClass(
        'data-[nested-dialog-open]:after:bg-black/20',
        'data-[nested-dialog-open]:after:backdrop-blur-[1px]',
        "data-[nested-dialog-open]:after:content-['']",
      );

      const parentDialog = document.querySelector<HTMLElement>('[data-slot="dialog-content"][data-nested-dialog-open]');
      expect(parentDialog).not.toBeNull();
      expect(parentDialog).toHaveClass(
        'data-[nested-dialog-open]:after:bg-black/20',
        'data-[nested-dialog-open]:after:backdrop-blur-[1px]',
        "data-[nested-dialog-open]:after:content-['']",
      );

      // Confirm deploy -> rootRequired alert hides synthetic internal log, surfaces copy-and-open terminal action, removes duplicate deploy buttons in report, and scrolls into view
      const reportAnchor = screen.getByTestId('connection-sandbox-report-anchor');
      const scrollIntoView = vi.fn();
      Object.defineProperty(reportAnchor, 'scrollIntoView', { configurable: true, value: scrollIntoView });

      await user.click(screen.getByRole('button', { name: 'connection.sandbox.deployConfirmAction' }));
      const deployAlert = await screen.findByTestId('connection-sandbox-deploy-result');
      expect(deployAlert).toHaveTextContent('connection.sandbox.deployRootRequired');
      expect(screen.queryByText('connection.sandbox.deployOutputSummary')).not.toBeInTheDocument();
      expect(screen.queryByText(/REMOTE_SANDBOX_ROOT_REQUIRED/)).not.toBeInTheDocument();
      expect(screen.getByTestId('connection-sandbox-deploy-open-terminal')).toHaveTextContent(
        'connection.sandbox.stageScriptAndOpenTerminal',
      );
      expect(deployAlert).toHaveTextContent('connection.sandbox.copyDeployScript');
      expect(screen.queryByTestId('connection-sandbox-deploy-now')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'connection.sandbox.retest' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();
      expect(reportAnchor).toHaveClass('scroll-mt-3');
      await waitFor(() => {
        expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
      });
    } finally {
      useProfileStore.setState({ profiles: previousProfiles });
    }
  });

  it('keeps Advanced details collapsible during reports, hides deploy script for unfixable userNamespaceUnavailable, omits one-click redeploy for manual rootfs prereqs, and guards empty network allowlist', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    // 1. Lightweight test does NOT force Advanced details open, and empty allowlist blocks Save
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: {
        mode: 'workspaceWrite',
        workspace: '/opt/apps/api',
        strictL3: false,
        network: { mode: 'allowlist', includeDevRegistries: true, customDomains: [] },
      },
      username: 'ops',
    });
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [['linux', 'passed'], ['bubblewrap', 'failed']],
      protocolVersion: null,
      passed: false,
      cancelled: false,
      packageMissing: true,
      installCommand: 'apt-get install -y bubblewrap',
    });

    const { unmount } = render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const advanced = await screen.findByTestId('connection-sandbox-advanced');
    expect(advanced).not.toHaveAttribute('open');

    await user.click(screen.getByRole('button', { name: 'connection.sandbox.test' }));
    await screen.findByTestId('connection-sandbox-report');
    expect(advanced).not.toHaveAttribute('open');
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();

    // Unchecking dev registries with no custom domains flags empty allowlist and disables Save & Test
    const devCheckbox = screen.getByRole('checkbox', { name: 'connection.sandbox.networkIncludeDev' });
    await user.click(devCheckbox);
    expect(screen.getByTestId('connection-sandbox-network-empty-error')).toHaveTextContent(
      'connection.sandbox.networkAllowlistEmpty',
    );
    const saveBtn = screen.getByRole('button', { name: 'common.save' });
    const testBtn = screen.getByTestId('connection-sandbox-test-btn');
    expect(saveBtn).toBeDisabled();
    expect(testBtn).toBeDisabled();
    expect(saveBtn).not.toHaveAttribute('title');
    expect(testBtn).not.toHaveAttribute('title');

    // Toggling L3 on keeps Network Access visible (no upward layout jump), locks it to Offline,
    // and shows one-click default L3 path filler for a lightweight path
    await user.click(screen.getByText('connection.sandbox.advancedSummary'));
    await user.click(screen.getByTestId('connection-sandbox-strict-l3'));
    expect(screen.getByTestId('connection-sandbox-network-section')).toBeInTheDocument();
    expect(screen.getByTestId('connection-sandbox-network-locked-hint')).toHaveTextContent(
      'connection.sandbox.networkLockedByL3',
    );
    expect(screen.getByRole('radio', { name: 'connection.sandbox.networkBlocked' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'connection.sandbox.networkBlocked' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'connection.sandbox.networkAllowlist' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'connection.sandbox.networkAllowlist' })).toHaveAttribute('aria-checked', 'false');
    await user.click(await screen.findByTestId('connection-sandbox-use-default-l3-workspace'));
    expect(screen.getByLabelText('connection.sandbox.workspace')).toHaveValue('/srv/shellspan-workspaces/default');
    expect(screen.getByRole('button', { name: 'common.save' })).toBeEnabled();
    unmount();

    // 2. L3 userNamespaceUnavailable hides deploy script section completely
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
      username: 'ops',
    });
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [
        ['executorProtocol', 'passed'],
        ['linux', 'passed'],
        ['bubblewrap', 'passed'],
        ['sandboxStart', 'failed'],
      ],
      protocolVersion: 1,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
      failureReason: 'userNamespaceUnavailable',
      deployScript: '#!/usr/bin/env sh\n# Subsystem shellspan-bwrap-v1',
    });

    const { unmount: unmount2 } = render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    await user.click(await screen.findByRole('button', { name: 'connection.sandbox.test' }));
    expect(await screen.findByTestId('connection-sandbox-failure-reason')).toHaveTextContent(
      'connection.sandbox.failureReason.userNamespaceUnavailable',
    );
    expect(screen.queryByTestId('connection-sandbox-deploy-section')).not.toBeInTheDocument();
    expect(screen.getByTestId('connection-sandbox-start-remediation')).toBeInTheDocument();
    unmount2();

    // 3. L3 rootfsIncomplete with executor+bwrap ready shows manual prereq hint without one-click redeploy button
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
      username: 'ops',
    });
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [
        ['executorProtocol', 'passed'],
        ['linux', 'passed'],
        ['bubblewrap', 'passed'],
        ['sandboxStart', 'failed'],
      ],
      protocolVersion: 1,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
      failureReason: 'rootfsIncomplete',
      deployScript: '#!/usr/bin/env sh\n# Subsystem shellspan-bwrap-v1',
    });

    render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    await user.click(await screen.findByRole('button', { name: 'connection.sandbox.test' }));
    const deploySection = await screen.findByTestId('connection-sandbox-deploy-section');
    expect(deploySection).toHaveTextContent('connection.sandbox.deployScriptHintManualPrereq');
    expect(screen.queryByTestId('connection-sandbox-deploy-now')).not.toBeInTheDocument();
  });

  it('stages setup script on the remote host, copies single-line run command, and handles staging/clipboard failures', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    const previousProfiles = useProfileStore.getState().profiles;
    useProfileStore.setState({
      profiles: [{
        id: 'profile',
        name: 'Prod Box',
        host: '10.0.0.10',
        port: 22,
        username: 'ops',
        authMethod: 'key',
        createdAt: 0,
        updatedAt: 0,
      } satisfies ConnectionProfile],
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    try {
      vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
        binding: 'binding',
        policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
        username: 'ops',
      });
      vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
        ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
        steps: [['executorProtocol', 'failed']],
        protocolVersion: null,
        passed: false,
        cancelled: false,
        packageMissing: false,
        installCommand: null,
        deployScript: '#!/usr/bin/env sh\n# Subsystem shellspan-bwrap-v1',
      });
      vi.mocked(tauri.invokeStageProfileSandboxDeployScript)
        .mockRejectedValueOnce(new Error('SANDBOX_STAGE_SCRIPT_FAILED'))
        .mockResolvedValueOnce({
          remotePath: '/tmp/shellspan-sandbox-setup.aB3x9K',
          command: 'sudo sh /tmp/shellspan-sandbox-setup.aB3x9K',
          requiresSudo: true,
        });

      render(<ConnectionSandboxDialog profileId="profile" />);
      await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
      await user.click(await screen.findByRole('button', { name: 'connection.sandbox.test' }));

      mockConnect.mockClear();
      vi.mocked(toast.error).mockClear();
      vi.mocked(toast.success).mockClear();
      const stageOpenBtn = await screen.findByTestId('connection-sandbox-script-open-terminal');
      // Remote staging failure keeps dialog open and alerts user instead of opening terminal
      await user.click(stageOpenBtn);
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('connection.sandbox.stageScriptFailed'));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(mockConnect).not.toHaveBeenCalled();

      // Staging success copies single-line run command, notifies user, closes dialog, and opens terminal
      vi.mocked(tauri.invokeCancelConnectionPreflight).mockClear();
      await user.click(stageOpenBtn);
      await waitFor(() => {
        expect(tauri.invokeStageProfileSandboxDeployScript).toHaveBeenLastCalledWith(
          'profile',
          'binding',
          { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
          expect.stringMatching(/^sandbox-stage-script-/),
        );
        expect(writeText).toHaveBeenCalledWith('sudo sh /tmp/shellspan-sandbox-setup.aB3x9K');
        expect(toast.success).toHaveBeenCalledWith('connection.sandbox.stagedScriptOpeningTerminal');
        expect(mockConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'profile', host: '10.0.0.10' }));
      });
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(tauri.invokeCancelConnectionPreflight).not.toHaveBeenCalled();
    } finally {
      useProfileStore.setState({ profiles: previousProfiles });
    }
  });

  it('allows cancelling an in-flight deploy script upload from the footer without showing a failure toast', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    const previousProfiles = useProfileStore.getState().profiles;
    useProfileStore.setState({
      profiles: [{
        id: 'profile',
        name: 'Prod Box',
        host: '10.0.0.10',
        port: 22,
        username: 'ops',
        authMethod: 'key',
        createdAt: 0,
        updatedAt: 0,
      } satisfies ConnectionProfile],
    });
    let rejectStage!: (reason?: unknown) => void;
    const pendingStage = new Promise<never>((_, reject) => { rejectStage = reject; });

    try {
      vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
        binding: 'binding',
        policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
        username: 'ops',
      });
      vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
        ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
        steps: [['executorProtocol', 'failed']],
        protocolVersion: null,
        passed: false,
        cancelled: false,
        packageMissing: false,
        installCommand: null,
        deployScript: '#!/usr/bin/env sh\n# Subsystem shellspan-bwrap-v1',
      });
      vi.mocked(tauri.invokeStageProfileSandboxDeployScript).mockReturnValueOnce(pendingStage);

      render(<ConnectionSandboxDialog profileId="profile" />);
      await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
      await user.click(await screen.findByRole('button', { name: 'connection.sandbox.test' }));

      vi.mocked(tauri.invokeCancelConnectionPreflight).mockClear();
      vi.mocked(toast.error).mockClear();
      await user.click(await screen.findByTestId('connection-sandbox-script-open-terminal'));

      expect(screen.queryByTestId('connection-sandbox-disable-btn')).not.toBeInTheDocument();
      const body = document.querySelector('[data-slot="compact-dialog-body"]');
      expect(body).toHaveAttribute('aria-busy', 'true');
      await user.keyboard('{Escape}');
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      const cancelBtn = await screen.findByRole('button', { name: 'common.cancel' });
      await user.click(cancelBtn);

      expect(tauri.invokeCancelConnectionPreflight).toHaveBeenCalledWith(
        expect.stringMatching(/^sandbox-stage-script-/),
      );
      rejectStage(new Error('cancelled'));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'common.close' })).toBeInTheDocument();
      });
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      useProfileStore.setState({ profiles: previousProfiles });
    }
  });

  it('still opens host terminal with an info toast when staging succeeds but clipboard write fails', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    const previousProfiles = useProfileStore.getState().profiles;
    useProfileStore.setState({
      profiles: [{
        id: 'profile',
        name: 'Prod Box',
        host: '10.0.0.10',
        port: 22,
        username: 'ops',
        authMethod: 'key',
        createdAt: 0,
        updatedAt: 0,
      } satisfies ConnectionProfile],
    });
    const writeText = vi.fn().mockRejectedValueOnce(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    try {
      vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
        binding: 'binding',
        policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
        username: 'ops',
      });
      vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
        ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
        steps: [['executorProtocol', 'failed']],
        protocolVersion: null,
        passed: false,
        cancelled: false,
        packageMissing: false,
        installCommand: null,
        deployScript: '#!/usr/bin/env sh\n# Subsystem shellspan-bwrap-v1',
      });
      vi.mocked(tauri.invokeStageProfileSandboxDeployScript).mockResolvedValueOnce({
        remotePath: '/tmp/shellspan-sandbox-setup.Xy90Zq',
        command: 'sh /tmp/shellspan-sandbox-setup.Xy90Zq',
        requiresSudo: false,
      });

      render(<ConnectionSandboxDialog profileId="profile" />);
      await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
      await user.click(await screen.findByRole('button', { name: 'connection.sandbox.test' }));

      mockConnect.mockClear();
      vi.mocked(toast.info).mockClear();
      await user.click(await screen.findByTestId('connection-sandbox-script-open-terminal'));
      await waitFor(() => {
        expect(toast.info).toHaveBeenCalledWith('connection.sandbox.stagedScriptCopyFailedOpeningTerminal');
        expect(mockConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'profile', host: '10.0.0.10' }));
      });
    } finally {
      useProfileStore.setState({ profiles: previousProfiles });
    }
  });

  it('ignores hidden invalid or stale workspace paths when switching to guardedOps', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
      username: 'ops',
    });
    vi.mocked(tauri.invokeSaveProfileSandbox).mockResolvedValueOnce(undefined);

    render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const input = await screen.findByLabelText('connection.sandbox.workspace');
    fireEvent.change(input, { target: { value: '/opt/../bad' } });
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();

    // Switching to Guarded Ops hides workspace input, re-enables Save, and saves empty workspace
    await user.click(screen.getByRole('radio', { name: /connection\.sandbox\.mode\.guardedOps/ }));
    expect(screen.queryByLabelText('connection.sandbox.workspace')).not.toBeInTheDocument();
    const saveBtn = screen.getByRole('button', { name: 'common.save' });
    expect(saveBtn).toBeEnabled();

    await user.click(saveBtn);
    await waitFor(() => {
      expect(tauri.invokeSaveProfileSandbox).toHaveBeenLastCalledWith(
        'profile',
        'binding',
        { mode: 'guardedOps', workspace: '' },
      );
    });
  });

  it('distinguishes non-writable existing lightweight workspace from missing directory, replaces stale L3 path on lightweight switch, and offers user home presets', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');

    // 1. Saved L3 default path on non-root account switches cleanly to /home/admin when toggling to lightweight
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
      username: 'admin',
    });
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [
        ['linux', 'passed'],
        ['bubblewrap', 'passed'],
        ['sandboxStart', 'passed'],
        ['workspaceRead', 'passed'],
        ['workspaceWrite', 'failed'],
        ['networkIsolation', 'passed'],
      ],
      protocolVersion: null,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
    });

    render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const strictCheckbox = await screen.findByTestId('connection-sandbox-strict-l3');
    await user.click(strictCheckbox);

    const workspaceInput = screen.getByLabelText('connection.sandbox.workspace');
    expect(workspaceInput).toHaveValue('/home/admin');
    expect(screen.getByTestId('connection-sandbox-lightweight-presets')).toHaveTextContent('/home/admin');
    expect(screen.getByTestId('connection-sandbox-lightweight-presets')).toHaveTextContent('/home/admin/workspace');

    // Change to a root-owned directory and test -> read passes, write fails -> shows not-writable remediation instead of create-directory
    fireEvent.change(workspaceInput, { target: { value: '/srv/shellspan-workspaces/default' } });
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.test' }));

    const report = await screen.findByTestId('connection-sandbox-report');
    expect(report).toHaveTextContent('connection.sandbox.report.workspaceNotWritable');
    const remediation = screen.getByTestId('connection-sandbox-workspace-remediation');
    expect(remediation).toHaveTextContent('connection.sandbox.workspaceNotWritableHintWithUser');
    expect(screen.queryByTestId('connection-sandbox-create-workspace')).not.toBeInTheDocument();
    expect(screen.getByTestId('connection-sandbox-edit-workspace')).toBeInTheDocument();

    // One-click "Use /home/admin" fills the writable home path and clears the failed report
    await user.click(screen.getByTestId('connection-sandbox-use-home-workspace'));
    expect(workspaceInput).toHaveValue('/home/admin');
    expect(screen.queryByTestId('connection-sandbox-report')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common.save' })).toBeEnabled();
  });

  it('surfaces executorOutdated with primary redeploy action and shows su fallback hint when staging script', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    const previousProfiles = useProfileStore.getState().profiles;
    useProfileStore.setState({
      profiles: [{
        id: 'profile',
        name: 'TencentOS',
        host: '10.0.0.3',
        port: 22,
        username: 'admin',
        authMethod: 'key',
        createdAt: 0,
        updatedAt: 0,
      } satisfies ConnectionProfile],
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    try {
      vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
        binding: 'binding',
        policy: { mode: 'workspaceWrite', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
        username: 'admin',
      });
      vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
        ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
        steps: [
          ['executorProtocol', 'passed'],
          ['linux', 'passed'],
          ['bubblewrap', 'passed'],
          ['sandboxStart', 'failed'],
          ['workspaceRead', 'blocked'],
        ],
        protocolVersion: 1,
        passed: false,
        cancelled: false,
        packageMissing: false,
        installCommand: null,
        failureReason: 'executorOutdated',
        deployScript: '#!/usr/bin/env sh\n# Subsystem shellspan-bwrap-v1',
      });
      vi.mocked(tauri.invokeStageProfileSandboxDeployScript).mockResolvedValueOnce({
        remotePath: '/tmp/shellspan-sandbox-setup.aB3x9K',
        command: 'sudo sh /tmp/shellspan-sandbox-setup.aB3x9K',
        requiresSudo: true,
        fallbackCommand: "su - root -c 'sh /tmp/shellspan-sandbox-setup.aB3x9K'",
      });

      render(<ConnectionSandboxDialog profileId="profile" />);
      await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
      await user.click(await screen.findByRole('button', { name: 'connection.sandbox.test' }));

      expect(await screen.findByTestId('connection-sandbox-failure-reason')).toHaveTextContent(
        'connection.sandbox.failureReason.executorOutdated',
      );
      const deployBtn = screen.getByTestId('connection-sandbox-deploy-now');
      expect(deployBtn).toHaveAttribute('data-variant', 'default');
      expect(deployBtn).toHaveTextContent('connection.sandbox.redeployNow');

      vi.mocked(toast.success).mockClear();
      await user.click(screen.getByTestId('connection-sandbox-script-open-terminal'));
      await waitFor(() => {
        expect(toast.success).toHaveBeenCalledWith(
          'connection.sandbox.stagedScriptOpeningTerminalWithFallback',
          { duration: 12000 },
        );
      });
    } finally {
      useProfileStore.setState({ profiles: previousProfiles });
    }
  });

  it('reports policyFailed instead of workspaceNotWritable when workspaceWrite fails in strict L3 readOnly mode', async () => {
    const user = userEvent.setup();
    const tauri = await import('@/lib/ipc/tauri');
    vi.mocked(tauri.invokeGetProfileSandbox).mockResolvedValueOnce({
      binding: 'binding',
      policy: { mode: 'readOnly', workspace: '/srv/shellspan-workspaces/default', strictL3: true },
      username: 'admin',
    });
    vi.mocked(tauri.invokeTestProfileSandbox).mockResolvedValueOnce({
      ssh: { operationId: 'test', status: 'passed', checkedAt: 0, steps: [] },
      steps: [
        ['executorProtocol', 'passed'],
        ['linux', 'passed'],
        ['bubblewrap', 'passed'],
        ['sandboxStart', 'passed'],
        ['workspaceRead', 'passed'],
        ['workspaceWrite', 'failed'],
      ],
      protocolVersion: 1,
      passed: false,
      cancelled: false,
      packageMissing: false,
      installCommand: null,
    });

    render(<ConnectionSandboxDialog profileId="profile" />);
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    await user.click(await screen.findByRole('button', { name: 'connection.sandbox.test' }));

    const report = await screen.findByTestId('connection-sandbox-report');
    expect(report).toHaveTextContent('connection.sandbox.report.policyFailed');
    expect(report).not.toHaveTextContent('connection.sandbox.report.workspaceNotWritable');
  });

  it('ignores backdrop clicks while editing sandbox settings and still allows Escape', async () => {
    render(<ConnectionSandboxDialog profileId="profile" />);
    fireEvent.click(screen.getByRole('button', { name: 'connection.sandbox.manage' }));
    const save = await screen.findByRole('button', { name: 'common.save' });
    await waitFor(() => expect(save).toBeEnabled());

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
