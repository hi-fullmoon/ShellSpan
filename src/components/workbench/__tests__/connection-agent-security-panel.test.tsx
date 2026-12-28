import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { ConnectionAgentSecurityPanel } from '../connection-agent-security-panel';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const tauriMocks = vi.hoisted(() => ({
  getSandbox: vi.fn(),
  saveSandbox: vi.fn(),
  getSudo: vi.fn(),
  saveSudo: vi.fn(),
  getMemorySummary: vi.fn(),
  getApprovalRulesSummary: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', async (original) => ({
  ...(await original<typeof import('@/lib/ipc/tauri')>()),
  invokeGetProfileSandbox: tauriMocks.getSandbox,
  invokeSaveProfileSandbox: tauriMocks.saveSandbox,
  invokeGetProfileSudoPolicy: tauriMocks.getSudo,
  invokeSaveProfileSudoPolicy: tauriMocks.saveSudo,
  invokeProfileMemorySummary: tauriMocks.getMemorySummary,
  invokeProfileApprovalRuleSummary: tauriMocks.getApprovalRulesSummary,
}));

describe('ConnectionAgentSecurityPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tauriMocks.getSandbox.mockResolvedValue({
      binding: 'sandbox-binding',
      policy: null,
    });
    tauriMocks.getSudo.mockResolvedValue({
      profileBinding: 'sudo-binding',
      host: '10.0.0.10',
      port: 22,
      username: 'ops',
      revision: null,
      runner: null,
      operations: [],
    });
    tauriMocks.saveSandbox.mockResolvedValue(undefined);
    tauriMocks.saveSudo.mockResolvedValue(undefined);
    tauriMocks.getMemorySummary.mockResolvedValue({
      profileId: 'profile-1',
      activeRuleCount: 0,
      activeFactCount: 0,
      staleCount: 0,
      pendingProposalCount: 0,
    });
    tauriMocks.getApprovalRulesSummary.mockResolvedValue({
      profileId: 'profile-1',
      allowedCount: 0,
      totalAutoHits: 0,
    });
  });

  afterEach(() => {
    useAiSettingsStore.setState({ initialized: false, agentSandboxEnabled: false });
  });

  it('renders disabled/unconfigured summaries and CardAction triggers for a non-root profile', async () => {
    render(
      <ConnectionAgentSecurityPanel
        profileId="profile-1"
        username="ops"
        hasUnsavedConnectionChanges={false}
        savingConnection={false}
        onSaveConnection={vi.fn()}
      />,
    );

    const sandboxCard = screen.getByTestId('connection-security-sandbox-card');
    const sudoCard = screen.getByTestId('connection-security-sudo-card');
    const memoryCard = screen.getByTestId('connection-security-memory-card');
    const approvalRulesCard = screen.getByTestId('connection-security-approval-rules-card');

    const sandboxAction = sandboxCard.querySelector('[data-slot="card-action"] button');
    const sudoAction = sudoCard.querySelector('[data-slot="card-action"] button');
    const memoryAction = memoryCard.querySelector('[data-slot="card-action"] button');
    const approvalRulesAction = approvalRulesCard.querySelector('[data-slot="card-action"] button');
    expect(sandboxAction).toHaveTextContent('connection.security.configure');
    expect(sandboxAction).toHaveAttribute('aria-label', 'connection.sandbox.manage');
    expect(sudoAction).toHaveTextContent('connection.security.manage');
    expect(sudoAction).toHaveAttribute('aria-label', 'connection.sudo.manage');
    expect(memoryAction).toHaveTextContent('connection.security.manage');
    expect(memoryAction).toHaveAttribute('aria-label', 'connection.memory.manage');
    expect(approvalRulesAction).toHaveTextContent('connection.security.manage');
    expect(approvalRulesAction).toHaveAttribute('aria-label', 'connection.approvalRules.manage');
    for (const action of [sandboxAction, sudoAction, memoryAction, approvalRulesAction]) {
      expect(action).toHaveAttribute('data-variant', 'soft');
      expect(action).toHaveClass('h-8', 'rounded-lg');
    }

    await waitFor(() => {
      expect(sandboxCard).toHaveTextContent('connection.security.status.disabled');
      expect(sudoCard).toHaveTextContent('connection.security.status.notConfigured');
    });
    expect(screen.queryByTestId('connection-security-root-hint')).not.toBeInTheDocument();
  });

  it('renders active sandbox workspace, sudo operation count, dedicated runner badge, and root account hint', async () => {
    tauriMocks.getSandbox.mockResolvedValueOnce({
      binding: 'sandbox-binding',
      policy: { mode: 'clientReadOnly', workspace: '/var/log/nginx' },
    });
    tauriMocks.getSudo.mockResolvedValueOnce({
      profileBinding: 'sudo-binding',
      host: '10.0.0.10',
      port: 22,
      username: 'root',
      revision: 2,
      runner: { port: 2222, username: 'shellspan-runner', hostKeySha256: 'SHA256:abc' },
      operations: [
        { id: 'reload-nginx', label: 'Reload nginx', command: '/usr/sbin/nginx -s reload' },
        { id: 'check-status', label: 'Check status', command: '/bin/systemctl status nginx' },
      ],
    });

    render(
      <ConnectionAgentSecurityPanel
        profileId="profile-root"
        username="root"
        initialSandboxMode="clientReadOnly"
        hasUnsavedConnectionChanges={false}
        savingConnection={false}
        onSaveConnection={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('/var/log/nginx')).toBeInTheDocument();
      expect(screen.getByText('connection.sandbox.badge.clientReadOnly')).toBeInTheDocument();
      expect(screen.getByText('connection.security.sudoCount:{"count":2}')).toBeInTheDocument();
      expect(screen.getByText('connection.security.sudoRunnerBadge')).toBeInTheDocument();
    });
    const rootHint = screen.getByTestId('connection-security-root-hint');
    expect(rootHint).toHaveTextContent('connection.security.rootAccountHint');
    expect(rootHint).toHaveAttribute('data-surface', 'soft');
  });

  it('shows root-not-needed status badge on a root profile when no elevated operations are saved', async () => {
    render(
      <ConnectionAgentSecurityPanel
        profileId="profile-root"
        username="root"
        hasUnsavedConnectionChanges={false}
        savingConnection={false}
        onSaveConnection={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('connection.security.status.rootNotNeeded')).toBeInTheDocument();
    });
  });

  it('blocks security dialogs and offers quick save when connection changes are unsaved', async () => {
    const onSaveConnection = vi.fn();

    render(
      <ConnectionAgentSecurityPanel
        profileId="profile-1"
        username="ops"
        hasUnsavedConnectionChanges={true}
        savingConnection={false}
        onSaveConnection={onSaveConnection}
      />,
    );

    expect(screen.getByTestId('connection-security-unsaved-alert')).toHaveTextContent(
      'connection.security.unsavedChangesHint',
    );
    expect(screen.getByRole('button', { name: 'connection.sandbox.manage' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'connection.sudo.manage' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'connection.security.saveConnectionFirst' }));
    expect(onSaveConnection).toHaveBeenCalledTimes(1);
  });

  it('shows inline retry when loading policy summary fails and recovers on retry', async () => {
    tauriMocks.getSandbox.mockRejectedValueOnce(new Error('load failed'));

    render(
      <ConnectionAgentSecurityPanel
        profileId="profile-1"
        username="ops"
        hasUnsavedConnectionChanges={false}
        savingConnection={false}
        onSaveConnection={vi.fn()}
      />,
    );

    expect(await screen.findByText('connection.sandbox.loadFailed')).toBeInTheDocument();

    tauriMocks.getSandbox.mockResolvedValueOnce({
      binding: 'sandbox-binding',
      policy: { mode: 'readOnly', workspace: '/srv/shellspan-workspaces/app' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));

    await waitFor(() => {
      expect(screen.getByText('connection.sandbox.badge.readOnly')).toBeInTheDocument();
      expect(screen.getByText('/srv/shellspan-workspaces/app')).toBeInTheDocument();
    });
  });

  it('updates sudo summary badge immediately after saving inside the sudo dialog', async () => {
    render(
      <ConnectionAgentSecurityPanel
        profileId="profile-1"
        username="ops"
        hasUnsavedConnectionChanges={false}
        savingConnection={false}
        onSaveConnection={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('connection.security.status.notConfigured')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'connection.sudo.manage' }));
    fireEvent.click(await screen.findByRole('button', { name: 'connection.sudo.add' }));

    fireEvent.change(screen.getByLabelText('connection.sudo.field.id'), { target: { value: 'check-nginx' } });
    fireEvent.change(screen.getByLabelText('connection.sudo.field.label'), { target: { value: 'Check nginx' } });
    fireEvent.change(screen.getByLabelText('connection.sudo.field.command'), { target: { value: '/usr/sbin/nginx -t' } });

    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      expect(screen.getByText('connection.security.sudoCount:{"count":1}')).toBeInTheDocument();
      expect(screen.getByText('connection.security.status.blockingTools')).toBeInTheDocument();
      expect(screen.getByTestId('connection-security-sudo-blocking-alert')).toHaveTextContent(
        'connection.security.sudoDraftBlockingHint',
      );
    });
  });

  it('warns when a root profile has legacy saved sudo operations that disable ordinary Agent tools', async () => {
    tauriMocks.getSudo.mockResolvedValueOnce({
      profileBinding: 'sudo-binding',
      host: '10.0.0.10',
      port: 22,
      username: 'root',
      revision: 'rev-legacy',
      runner: null,
      operations: [
        { id: 'check-nginx', label: 'Check nginx', command: '/usr/sbin/nginx -t' },
      ],
    });

    render(
      <ConnectionAgentSecurityPanel
        profileId="profile-root"
        username="root"
        hasUnsavedConnectionChanges={false}
        savingConnection={false}
        onSaveConnection={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('connection.security.status.blockingTools')).toBeInTheDocument();
      expect(screen.getByTestId('connection-security-sudo-blocking-alert')).toHaveTextContent(
        'connection.security.sudoRootBlockingHint',
      );
    });
    expect(screen.queryByTestId('connection-security-root-hint')).not.toBeInTheDocument();
  });

  it('does not block a remote sandbox profile when local sandbox is off, while still warning on another profile sudo lock', async () => {
    useAiSettingsStore.setState({ initialized: true, agentSandboxEnabled: false });
    tauriMocks.getSandbox.mockResolvedValueOnce({
      binding: 'sandbox-binding',
      policy: { mode: 'guardedOps', workspace: '/srv/app' },
    });
    tauriMocks.getSudo.mockResolvedValueOnce({
      profileBinding: 'sudo-binding',
      host: '10.0.0.10',
      port: 22,
      username: 'ops',
      revision: null,
      runner: null,
      operations: [],
      managedByOtherProfile: 'Prod Elevated',
    });

    render(
      <ConnectionAgentSecurityPanel
        profileId="profile-1"
        username="ops"
        initialSandboxMode="guardedOps"
        hasUnsavedConnectionChanges={false}
        savingConnection={false}
        onSaveConnection={vi.fn()}
      />,
    );

    await waitFor(() => {
      const badge = screen.getByText('connection.sandbox.badge.guardedOps');
      expect(badge).toBeInTheDocument();
      expect(badge.className).toContain('emerald');
      expect(screen.getByTestId('connection-security-sudo-blocking-alert')).toHaveTextContent(
        'connection.security.sudoOtherProfileHint:{"profile":"Prod Elevated"}',
      );
    });
    expect(screen.queryByTestId('connection-security-sandbox-global-off-alert')).not.toBeInTheDocument();
  });

  it('renders host memory counts including rules, facts, pending proposals, and stale entries', async () => {
    tauriMocks.getMemorySummary.mockResolvedValueOnce({
      profileId: 'profile-1',
      activeRuleCount: 2,
      activeFactCount: 4,
      staleCount: 1,
      pendingProposalCount: 1,
    });

    render(
      <ConnectionAgentSecurityPanel
        profileId="profile-1"
        username="ops"
        hasUnsavedConnectionChanges={false}
        savingConnection={false}
        onSaveConnection={vi.fn()}
      />,
    );

    const memoryCard = screen.getByTestId('connection-security-memory-card');
    await waitFor(() => {
      expect(memoryCard).toHaveTextContent('connection.security.memoryRuleCount:{"count":2}');
      expect(memoryCard).toHaveTextContent('connection.security.memoryFactCount:{"count":4}');
      expect(memoryCard).toHaveTextContent('connection.security.memoryPendingCount:{"count":1}');
      expect(memoryCard).toHaveTextContent('connection.security.memoryStaleCount:{"count":1}');
    });
  });

  it('renders trusted auto-approval rules count and auto-hit count', async () => {
    tauriMocks.getApprovalRulesSummary.mockResolvedValueOnce({
      profileId: 'profile-1',
      allowedCount: 3,
      totalAutoHits: 12,
    });

    render(
      <ConnectionAgentSecurityPanel
        profileId="profile-1"
        username="ops"
        hasUnsavedConnectionChanges={false}
        savingConnection={false}
        onSaveConnection={vi.fn()}
      />,
    );

    const rulesCard = screen.getByTestId('connection-security-approval-rules-card');
    await waitFor(() => {
      expect(rulesCard).toHaveTextContent('connection.security.approvalRulesCount:{"count":3}');
      expect(rulesCard).toHaveTextContent('connection.security.approvalRulesAutoHits:{"count":12}');
    });
  });
});
