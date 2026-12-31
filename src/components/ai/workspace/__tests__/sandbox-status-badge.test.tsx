import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SectionNav } from '@/components/titlebar/section-nav';
import type { AiConversationNode } from '@/lib/ai/conversation-node';
import * as tauri from '@/lib/ipc/tauri';
import * as sandboxTerminal from '@/lib/terminal/sandbox-terminal';
import { initI18n } from '@/locales';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { AiConversation } from '../ai-conversation';
import { AiSessionHeader } from '../ai-session-header';
import {
  elideSandboxPathMiddle,
  formatSandboxWorkspacePath,
  SandboxStatusBadge,
} from '../sandbox-status-badge';

const initialAiSettings = useAiSettingsStore.getState();
const initialAiPanel = useAiPanelStore.getState();
const initialFocus = useAgentWorkspaceStore.getState();

describe('SandboxStatusBadge', () => {
  afterEach(() => {
    cleanup();
    useAiSettingsStore.setState(initialAiSettings, true);
    useAiPanelStore.setState(initialAiPanel, true);
    useAgentWorkspaceStore.setState(initialFocus, true);
    useAppStore.setState({ activeSection: 'workbench' });
  });

  it('renders nothing for unsandboxed sessions', () => {
    const { container } = render(
      <SandboxStatusBadge
        target={{
          kind: 'local',
          targetId: 'local-1',
          sessionId: 'term-1',
          cwd: '/Users/demo/repo',
        }}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows macOS sandbox posture details with compact workspace path, copy action, and sandbox terminal button', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    const onOpenSandboxTerminal = vi.fn();
    const user = userEvent.setup();
    const fullPath = '/Users/demo/.shellspan/sandboxes/0123456789abcdef0123456789abcdef/workspace';
    render(
      <SandboxStatusBadge
        target={{
          kind: 'local',
          targetId: 'local-1',
          sessionId: 'term-1',
          cwd: fullPath,
          localSandboxRequired: 'macNono',
        }}
        onOpenSandboxTerminal={onOpenSandboxTerminal}
      />,
    );

    const trigger = screen.getByRole('button', { name: /macOS nono/i });
    await user.click(trigger);

    expect(await screen.findByText('macOS nono')).toBeInTheDocument();
    const compactPath = screen.getByText('sandbox/01234567…/workspace');
    expect(compactPath).not.toHaveAttribute('title');

    await user.click(screen.getByRole('button', { name: 'Copy full workspace path' }));
    await waitFor(async () => {
      expect(await navigator.clipboard.readText()).toBe(fullPath);
    });

    await user.click(screen.getByRole('button', { name: 'Open sandbox terminal' }));
    expect(onOpenSandboxTerminal).toHaveBeenCalledTimes(1);
  });

  it('shows remote sandbox posture for sandboxed SSH sessions', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    const user = userEvent.setup();
    render(
      <SandboxStatusBadge
        remoteSandboxMode="clientReadOnly"
        target={{
          kind: 'remote',
          targetId: 'remote-1',
          sessionId: 'term-2',
          rootPath: '/etc/nginx',
          remoteSandboxRequired: true,
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /SSH Read-only Diagnostics/i }));
    expect(await screen.findByText('SSH Read-only Diagnostics')).toBeInTheDocument();
    expect(screen.getByText('Read-only diagnostic guard (edits require confirmation)')).toBeInTheDocument();
    expect(screen.getByText('/etc/nginx')).toBeInTheDocument();
  });

  it('shows guarded operations posture for zero-config SSH sessions', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    const user = userEvent.setup();
    render(
      <SandboxStatusBadge
        remoteSandboxMode="guardedOps"
        target={{
          kind: 'remote',
          targetId: 'remote-2',
          sessionId: 'term-3',
          rootPath: '/etc/nginx',
          remoteSandboxRequired: true,
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /SSH Guarded Ops/i }));
    expect(await screen.findByText('SSH Guarded Ops')).toBeInTheDocument();
    expect(screen.getByText('Standard SSH (pre-write Diff + snapshot rollback)')).toBeInTheDocument();
  });

  it('reflects active macOS sandbox proxy network policy in the popover', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    useAiSettingsStore.setState({
      agentSandboxNetworkMode: 'customAllowlist',
      agentSandboxNetworkAllowlist: ['registry.npmmirror.com', '*.corp.internal'],
    });
    const user = userEvent.setup();
    render(
      <SandboxStatusBadge
        target={{
          kind: 'local',
          targetId: 'local-1',
          sessionId: 'term-1',
          cwd: '/Users/demo/.shellspan/sandboxes/0123456789abcdef0123456789abcdef/workspace',
          localSandboxRequired: 'macNono',
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /macOS nono/i }));
    expect(await screen.findByText('Filtered proxy · 2 custom domain(s)')).toBeInTheDocument();
  });

  it('prefers the bound sandbox terminal policy and shows a drift hint when global allowlist changes', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    useAiSettingsStore.setState({
      agentSandboxNetworkMode: 'customAllowlist',
      agentSandboxNetworkAllowlist: ['registry.npmjs.org', 'api.example.com'],
    });
    const user = userEvent.setup();
    render(
      <SandboxStatusBadge
        target={{
          kind: 'local',
          targetId: 'local-1',
          sessionId: 'term-1',
          cwd: '/Users/demo/.shellspan/sandboxes/0123456789abcdef0123456789abcdef/workspace',
          localSandboxRequired: 'macNono',
        }}
        boundSandbox={{
          agentSessionId: 'agent-1',
          kind: 'macNono',
          workspaceRoot: '/Users/demo/.shellspan/sandboxes/0123456789abcdef0123456789abcdef/workspace',
          policyDigest: 'digest-1',
          networkMode: 'customAllowlist',
          allowedDomains: ['registry.npmjs.org'],
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /macOS nono/i }));
    expect(await screen.findByText('Filtered proxy · 1 custom domain(s)')).toBeInTheDocument();
    expect(screen.getByTestId('sandbox-status-drift-hint')).toBeInTheDocument();
  });

  it('shows blank workspace source notice and reveals the workspace directory in the file manager', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    const tauriSpy = vi.spyOn(tauri, 'isTauriRuntime').mockReturnValue(true);
    const infoSpy = vi.spyOn(tauri, 'invokeSandboxWorkspaceInfo').mockResolvedValue({ skippedCount: 0 });
    const revealSpy = vi.spyOn(tauri, 'invokeRevealPath').mockResolvedValue(undefined);
    const user = userEvent.setup();
    const fullPath = '/Users/demo/.shellspan/sandboxes/0123456789abcdef0123456789abcdef/workspace';

    render(
      <SandboxStatusBadge
        sessionId="agent-blank"
        target={{
          kind: 'local',
          targetId: 'local-1',
          sessionId: 'term-1',
          cwd: fullPath,
          localSandboxRequired: 'macNono',
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /macOS nono/i }));
    await waitFor(() => expect(infoSpy).toHaveBeenCalledWith('agent-blank'));
    expect(await screen.findByTestId('sandbox-status-source')).toHaveTextContent(
      'Blank managed workspace (no project imported)',
    );

    await user.click(screen.getByRole('button', { name: 'Reveal in file manager' }));
    await waitFor(() => expect(revealSpy).toHaveBeenCalledWith(fullPath));

    tauriSpy.mockRestore();
    infoSpy.mockRestore();
    revealSpy.mockRestore();
  });

  it('renders blocked domains and supports session-scoped and global allow actions from the tool violation banner', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    const allowDomain = vi.fn().mockResolvedValue(undefined);
    const allowSessionSpy = vi
      .spyOn(tauri, 'invokeAllowSessionSandboxDomain')
      .mockResolvedValue(['registry.npmmirror.com']);
    const restartSpy = vi
      .spyOn(sandboxTerminal, 'restartManagedSandboxTerminalIfOpen')
      .mockResolvedValue('restarted');
    sandboxTerminal.useSessionSandboxDomainsStore.setState({ domainsBySession: {} });
    useAiSettingsStore.setState({
      agentSandboxNetworkMode: 'devRegistries',
      agentSandboxNetworkAllowlist: [],
      allowSandboxDomain: allowDomain,
    });
    const user = userEvent.setup();
    const nodes: AiConversationNode[] = [
      {
        kind: 'tool',
        key: 'tool:cmd-1',
        sourceKind: 'agent',
        sessionId: 'sess-1',
        turnId: 'turn-1',
        stepId: 'step-1',
        firstSeq: 1,
        lastSeq: 2,
        timestamp: '2026-11-23T12:00:00.000Z',
        callId: 'cmd-1',
        name: 'exec_command',
        nativeName: 'exec_command',
        title: null,
        summary: '',
        state: 'succeeded',
        effect: 'stateChange',
        durationMs: 200,
        detailRef: { kind: 'agentTool', sessionId: 'sess-1', callId: 'cmd-1' },
        evidenceRefs: [],
        input: { command: 'curl https://registry.npmmirror.com/' },
        output: {
          output: 'curl: (56) Received HTTP code 403 from proxy',
          exitCode: 56,
          sandboxViolation: {
            category: 'networkBlocked',
            blockedDomains: ['registry.npmmirror.com'],
            hint: 'Blocked by sandbox proxy.',
          },
        },
        error: null,
        target: null,
        idempotency: 'no',
        approval: null,
      },
    ];

    render(<AiConversation nodes={nodes} status="idle" throughSeq={2} />);

    await user.click(screen.getByRole('button', { name: /Command/i }));
    expect(await screen.findByText('Blocked domains: registry.npmmirror.com')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Allow registry.npmmirror.com for session' }));
    await waitFor(() => expect(allowSessionSpy).toHaveBeenCalledWith('sess-1', 'registry.npmmirror.com'));
    expect(allowDomain).not.toHaveBeenCalled();
    await waitFor(() => expect(restartSpy).toHaveBeenCalledWith('sess-1', expect.any(Object)));

    await user.click(screen.getByRole('button', { name: 'Always allow' }));
    await waitFor(() => expect(allowDomain).toHaveBeenCalledWith('registry.npmmirror.com'));

    allowSessionSpy.mockRestore();
    restartSpy.mockRestore();
    sandboxTerminal.useSessionSandboxDomainsStore.setState({ domainsBySession: {} });
  });

  it('renders cleanly inside AiSessionHeader alongside the session title', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    const { container } = render(
      <AiSessionHeader
        title="Investigate nginx reload"
        context="/Users/demo/repo"
        status="idle"
        sandboxBadge={(
          <SandboxStatusBadge
            target={{
              kind: 'local',
              targetId: 'local-1',
              sessionId: 'term-1',
              cwd: '/Users/demo/.shellspan/sandboxes/0123456789abcdef0123456789abcdef/workspace',
              localSandboxRequired: 'macNono',
            }}
          />
        )}
      />,
    );

    const header = container.querySelector('[data-slot="ai-workspace-header"]');
    expect(header).toBeInTheDocument();
    expect(header?.querySelector('[data-slot="ai-sandbox-status-trigger"]')).toBeInTheDocument();
    expect(screen.getByText('Sandbox')).toBeInTheDocument();
  });

  it('supports adding blocked remote sandbox domains to the connection allowlist, hides actions in strict L3, and displays secret redaction count', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    const appendSpy = vi
      .spyOn(tauri, 'invokeAppendProfileSandboxDomain')
      .mockResolvedValue({
        binding: 'b2',
        policy: {
          mode: 'workspaceWrite',
          workspace: '/opt/apps/api',
          strictL3: false,
          network: {
            mode: 'allowlist',
            includeDevRegistries: true,
            customDomains: ['mirrors.aliyun.com'],
          },
        },
      });
    const user = userEvent.setup();
    const nodes: AiConversationNode[] = [
      {
        kind: 'tool',
        key: 'tool:remote-1',
        sourceKind: 'agent',
        sessionId: 'sess-remote',
        turnId: 'turn-1',
        stepId: 'step-1',
        firstSeq: 1,
        lastSeq: 2,
        timestamp: '2026-12-06T12:00:00.000Z',
        callId: 'remote-1',
        name: 'exec_command',
        nativeName: 'exec_command',
        title: null,
        summary: '',
        state: 'failed',
        effect: 'stateChange',
        durationMs: 200,
        detailRef: { kind: 'agentTool', sessionId: 'sess-remote', callId: 'remote-1' },
        evidenceRefs: [],
        input: { command: 'pip install stripe' },
        output: {
          channel: 'direct',
          sandbox: 'bubblewrapLightweight',
          remoteProfileId: 'profile-dev',
          strictL3: false,
          exitCode: 1,
          stderr: 'HTTP 403 Forbidden',
          redactedCount: 2,
          sandboxViolation: {
            category: 'networkBlocked',
            blockedDomains: ['mirrors.aliyun.com'],
            remoteProfileId: 'profile-dev',
            strictL3: false,
            hint: 'Blocked by remote sandbox domain allowlist proxy.',
          },
        },
        error: null,
        target: null,
        idempotency: 'no',
        approval: null,
      },
      {
        kind: 'tool',
        key: 'tool:remote-l3',
        sourceKind: 'agent',
        sessionId: 'sess-remote-l3',
        turnId: 'turn-1',
        stepId: 'step-2',
        firstSeq: 3,
        lastSeq: 4,
        timestamp: '2026-12-06T12:00:01.000Z',
        callId: 'remote-l3',
        name: 'exec_command',
        nativeName: 'exec_command',
        title: null,
        summary: '',
        state: 'failed',
        effect: 'stateChange',
        durationMs: 150,
        detailRef: { kind: 'agentTool', sessionId: 'sess-remote-l3', callId: 'remote-l3' },
        evidenceRefs: [],
        input: { command: 'curl https://evil.example.com' },
        output: {
          channel: 'direct',
          sandbox: 'bubblewrap',
          remoteProfileId: 'profile-prod',
          strictL3: true,
          exitCode: 7,
          stderr: 'Network is unreachable',
          sandboxViolation: {
            category: 'networkBlocked',
            blockedDomains: ['evil.example.com'],
            remoteProfileId: 'profile-prod',
            strictL3: true,
            hint: 'Blocked by strict L3 sandbox.',
          },
        },
        error: null,
        target: null,
        idempotency: 'no',
        approval: null,
      },
    ];

    render(<AiConversation nodes={nodes} status="idle" throughSeq={4} />);

    await user.click(screen.getByRole('button', { name: /pip install stripe/i }));
    expect(await screen.findByText('Redacted 2 sensitive secret(s)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add to connection allowlist' }));
    await waitFor(() => expect(appendSpy).toHaveBeenCalledWith('profile-dev', 'mirrors.aliyun.com'));

    await user.click(screen.getByRole('button', { name: /curl https:\/\/evil\.example\.com/i }));
    expect(await screen.findByText('Blocked domains: evil.example.com')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Allow evil\.example\.com/i })).not.toBeInTheDocument();

    appendSpy.mockRestore();
  });

  it('unmounts the popover immediately when switching top tabs so it cannot jump to the viewport corner', async () => {
    useAppStore.setState({ locale: 'en-US', activeSection: 'terminal' });
    useAiPanelStore.setState({ panelOpenBySection: { workbench: false, terminal: true } });
    await initI18n('en-US');
    const user = userEvent.setup();

    function Host() {
      const activeSection = useAppStore((state) => state.activeSection);
      return (
        <div>
          <SectionNav />
          <aside hidden={activeSection !== 'terminal'}>
            <SandboxStatusBadge
              remoteSandboxMode="guardedOps"
              target={{
                kind: 'remote',
                targetId: 'remote-2',
                sessionId: 'term-3',
                rootPath: '/opt/apps/project',
                remoteSandboxRequired: true,
              }}
            />
          </aside>
        </div>
      );
    }

    render(<Host />);

    await user.click(screen.getByRole('button', { name: /SSH Guarded Ops/i }));
    expect(await screen.findByText('Agent Sandbox Posture')).toBeInTheDocument();

    const workbenchTab = screen.getByRole('button', { name: 'Workbench' });
    fireEvent.pointerDown(workbenchTab, { pointerId: 1, pointerType: 'mouse', button: 0 });

    expect(useAppStore.getState().activeSection).toBe('workbench');
    expect(screen.queryByText('Agent Sandbox Posture')).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    // Returning to Terminal keeps the popover closed and lets the user reopen it cleanly.
    act(() => {
      useAppStore.setState({ activeSection: 'terminal' });
    });
    expect(screen.queryByText('Agent Sandbox Posture')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /SSH Guarded Ops/i }));
    expect(await screen.findByText('Agent Sandbox Posture')).toBeInTheDocument();
  });

  it('unmounts the popover immediately when closing the AI panel or toggling focus mode', async () => {
    useAppStore.setState({ locale: 'en-US', activeSection: 'terminal' });
    useAiPanelStore.setState({ panelOpenBySection: { workbench: false, terminal: true } });
    await initI18n('en-US');
    const user = userEvent.setup();

    render(
      <SandboxStatusBadge
        remoteSandboxMode="guardedOps"
        target={{
          kind: 'remote',
          targetId: 'remote-2',
          sessionId: 'term-3',
          rootPath: '/opt/apps/project',
          remoteSandboxRequired: true,
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: /SSH Guarded Ops/i }));
    expect(await screen.findByText('Agent Sandbox Posture')).toBeInTheDocument();

    act(() => {
      useAgentWorkspaceStore.setState({ enabled: true });
    });
    expect(screen.queryByText('Agent Sandbox Posture')).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    act(() => {
      useAgentWorkspaceStore.setState({ enabled: false });
    });
    await user.click(screen.getByRole('button', { name: /SSH Guarded Ops/i }));
    expect(await screen.findByText('Agent Sandbox Posture')).toBeInTheDocument();

    act(() => {
      useAiPanelStore.getState().setOpen(false, 'terminal');
    });
    expect(screen.queryByText('Agent Sandbox Posture')).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
  });

  it('uses structured popover header, tooltip-backed path and icon actions without native title, and a text-only terminal action button', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    const tauriSpy = vi.spyOn(tauri, 'isTauriRuntime').mockReturnValue(true);
    const infoSpy = vi.spyOn(tauri, 'invokeSandboxWorkspaceInfo').mockResolvedValue({
      sourceRoot: '/Users/demo/Developer/ShellSpan',
      skippedCount: 0,
    });
    const user = userEvent.setup();
    const fullPath = '/Users/demo/.shellspan/sandboxes/76a89ce70123456789abcdef01234567/workspace';

    render(
      <SandboxStatusBadge
        sessionId="agent-structured"
        target={{
          kind: 'local',
          targetId: 'local-1',
          sessionId: 'term-1',
          cwd: fullPath,
          localSandboxRequired: 'macNono',
        }}
        onOpenSandboxTerminal={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /macOS nono/i }));
    const popover = await screen.findByText('Agent 沙箱态势');
    expect(popover.closest('[data-slot="popover-title"]')).not.toBeNull();
    expect(popover.closest('[data-slot="popover-header"]')).not.toBeNull();

    const sourceRow = await screen.findByTestId('sandbox-status-source');
    expect(sourceRow).toHaveTextContent('/Users/demo/Developer/ShellSpan');
    expect(sourceRow.querySelector('[title]')).toBeNull();

    const workspaceRow = document.querySelector('[data-slot="sandbox-status-workspace"]');
    expect(workspaceRow).not.toBeNull();
    expect(workspaceRow?.closest('dl')).toBe(sourceRow.closest('dl'));
    expect(workspaceRow?.querySelector('dt')).toHaveTextContent('受管工作区');
    expect(workspaceRow?.querySelector('dd')).toHaveTextContent('sandbox/76a89ce7…/workspace');
    expect(workspaceRow?.querySelector('[title]')).toBeNull();

    const openTerminalButton = screen.getByRole('button', { name: '打开沙箱终端' });
    expect(openTerminalButton.querySelector('svg')).toBeNull();

    tauriSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it('formats unified sandboxes and legacy Windows sandbox workspace paths consistently', () => {
    expect(
      formatSandboxWorkspacePath(
        '/Users/demo/.shellspan/sandboxes/76a89ce70123456789abcdef01234567/workspace/src',
        true,
      ),
    ).toBe('sandbox/76a89ce7…/workspace/src');
    expect(
      formatSandboxWorkspacePath(
        'C:/Users/demo/.shellspan/sandboxes/76a89ce70123456789abcdef01234567',
        true,
      ),
    ).toBe('sandbox/76a89ce7…');
    expect(
      formatSandboxWorkspacePath(
        'C:/Users/demo/.shellspan/sandboxes/76a89ce70123456789abcdef01234567/subdir',
        true,
      ),
    ).toBe('sandbox/76a89ce7…/subdir');
  });

  it('elides long paths in the middle without introducing duplicate ellipses', () => {
    const measure = (value: string) => Array.from(value).length * 7;

    expect(elideSandboxPathMiddle('/root', 140, measure)).toBe('/root');

    const longRemote = elideSandboxPathMiddle(
      '/var/lib/containers/services/prod/nginx/conf.d',
      140,
      measure,
    );
    expect(measure(longRemote)).toBeLessThanOrEqual(140);
    expect(longRemote).toContain('…');
    expect(longRemote.startsWith('/var/lib/')).toBe(true);
    expect(longRemote.endsWith('/conf.d')).toBe(true);

    const compactLocal = elideSandboxPathMiddle('sandbox/76a89ce7…/workspace', 140, measure);
    expect(measure(compactLocal)).toBeLessThanOrEqual(140);
    expect(compactLocal.match(/…/g)).toHaveLength(1);
    expect(compactLocal.startsWith('sandbox/')).toBe(true);
    expect(compactLocal.endsWith('/workspace')).toBe(true);
  });
});
