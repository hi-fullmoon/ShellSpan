import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { ConnectionSandboxDialog } from '../connection-sandbox-dialog';
import type { SandboxTestResult } from '@/types';

vi.mock('@/hooks/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/ipc/tauri', async original => ({
  ...await original<typeof import('@/lib/ipc/tauri')>(),
  invokeGetProfileSandbox: vi.fn().mockResolvedValue({ binding: 'binding', policy: { mode: 'readOnly', workspace: '/srv/shellspan-workspaces/example' } }),
  invokeSaveProfileSandbox: vi.fn().mockResolvedValue(undefined),
  invokeDeployProfileSandbox: vi.fn(),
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
    expect(test).toHaveAttribute('data-variant', 'link');
    expect(test).toHaveClass('h-auto', 'px-0');
    await waitFor(() => expect(test).toBeEnabled());
    fireEvent.click(test);
    fireEvent.click(await screen.findByRole('button', { name: 'connection.sandbox.copyInstall' }));
    const copied = await screen.findByRole('button', { name: 'common.copied' });
    expect(copied.querySelector('.lucide-check')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('apk add bubblewrap');
    expect(toast.success).not.toHaveBeenCalled();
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
    expect(resultAlert).toHaveClass('bg-app-warning/10', 'overflow-hidden', 'p-0');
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

    // Selecting Sandbox Isolation defaults to lightweight Bubblewrap without auto-filling a fake path
    await user.click(workspaceWriteRadio);
    const input = await screen.findByLabelText('connection.sandbox.workspace');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', '/opt/apps/project');
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();
    expect(screen.getByTestId('connection-sandbox-network-section')).toBeInTheDocument();
    expect(screen.queryByTestId('connection-sandbox-l3-guide')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: '/opt/apps/order-api' } });
    expect(screen.getByRole('button', { name: 'common.save' })).toBeEnabled();

    // Switch network to allowlist and enter comma-separated domains (EN + ZH commas, URL strip, dedupe)
    const blockedRadio = screen.getByRole('radio', { name: 'connection.sandbox.networkBlocked' });
    const allowlistRadio = screen.getByRole('radio', { name: 'connection.sandbox.networkAllowlist' });
    expect(blockedRadio).toHaveClass('bg-primary', 'text-primary-foreground');
    expect(allowlistRadio).not.toHaveClass('bg-primary');
    await user.click(allowlistRadio);
    expect(allowlistRadio).toHaveClass('bg-primary', 'text-primary-foreground');
    expect(blockedRadio).not.toHaveClass('bg-primary');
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

    // Re-run into missing state and verify switching to Read-Only resets to /var/log and clears the stale report
    await user.click(screen.getByRole('button', { name: 'connection.sandbox.test' }));
    await screen.findByTestId('connection-sandbox-workspace-remediation');
    await user.click(screen.getByTestId('connection-sandbox-switch-readonly'));
    expect(screen.queryByTestId('connection-sandbox-report')).not.toBeInTheDocument();
    expect(screen.getByLabelText('connection.sandbox.workspaceReadOnly')).toHaveValue('/var/log');
  });
});
