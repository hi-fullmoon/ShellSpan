import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkDiagnosticsSection } from '../network-diagnostics-section';

const ipcMocks = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(),
  getEnvironment: vi.fn(),
  runSelfCheck: vi.fn(),
  runProbe: vi.fn(),
  cancelCheck: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ipc/tauri')>()),
  isTauriRuntime: ipcMocks.isTauriRuntime,
  invokeGetNetworkEnvironment: ipcMocks.getEnvironment,
  invokeRunNetworkSelfCheck: ipcMocks.runSelfCheck,
  invokeRunNetworkProbe: ipcMocks.runProbe,
  invokeCancelNetworkCheck: ipcMocks.cancelCheck,
}));

vi.mock('sonner', () => ({
  toast: toastMocks,
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: 'zh-CN',
    setLocale: vi.fn(),
  }),
}));

describe('NetworkDiagnosticsSection', () => {
  beforeEach(() => {
    ipcMocks.isTauriRuntime.mockReturnValue(true);
    ipcMocks.getEnvironment.mockReset().mockResolvedValue({
      interfaces: [
        {
          name: 'en0',
          ipv4: ['192.168.1.42'],
          ipv6: ['fe80::1'],
          mac: 'a4:83:e7:2c:91:08',
        },
        {
          name: 'awdl0',
          ipv4: [],
          ipv6: ['fe80::709a:c0ff:fedf:c405'],
        },
      ],
      proxies: [
        { source: 'HTTPS_PROXY', value: 'http://***@127.0.0.1:7890/' },
      ],
    });
    ipcMocks.runSelfCheck.mockReset().mockResolvedValue({
      cancelled: false,
      totalLatencyMs: 220,
      items: [
        {
          id: 'local-dns',
          category: 'localDns',
          label: 'Local network & DNS',
          target: 'github.com · cloudflare.com',
          status: 'passed',
          latencyMs: 14,
          detail: '1 active interface(s); resolved 20.205.243.166',
        },
        {
          id: 'updater',
          category: 'updater',
          label: 'ShellSpan Update Service',
          target: 'https://github.com/hi-fullmoon/ShellSpan/releases/latest/download/latest.json',
          status: 'passed',
          latencyMs: 180,
          httpStatus: 200,
          detail: 'HTTP 200 · TLS verified',
        },
        {
          id: 'ai-route:openai',
          category: 'aiRoute',
          label: 'OpenAI',
          target: 'https://api.openai.com/v1',
          status: 'passed',
          latencyMs: 210,
          httpStatus: 401,
          detail: 'HTTP 401 · endpoint reachable (checked without API key)',
        },
      ],
    });
    ipcMocks.runProbe.mockReset().mockResolvedValue({
      target: 'https://api.github.com',
      host: 'api.github.com',
      port: 443,
      httpUrl: 'https://api.github.com/',
      cancelled: false,
      totalLatencyMs: 420,
      dns: {
        status: 'passed',
        latencyMs: 18,
        ipv4: ['20.205.243.168'],
        ipv6: [],
        detail: 'resolved 1 address record(s)',
      },
      tcp: {
        status: 'passed',
        latencyMs: 52,
        endpoint: '20.205.243.168:443',
        detail: 'TCP handshake succeeded',
      },
      ping: {
        status: 'passed',
        transmitted: 4,
        received: 4,
        lossPercent: 0,
        minMs: 48.2,
        avgMs: 52.6,
        maxMs: 58.9,
        jitterMs: 3.8,
        detail: '4/4 replies received (0% loss)',
      },
      http: {
        status: 'passed',
        latencyMs: 164,
        statusCode: 200,
        isTls: true,
        finalUrl: 'https://api.github.com/',
        detail: 'HTTP 200 · TLS verified',
      },
      traceroute: {
        status: 'passed',
        latencyMs: 380,
        hops: [
          { hop: 1, address: '192.168.1.1', rttsMs: [1.2, 1.1, 1.4] },
          { hop: 2, address: '*', rttsMs: [null, null, null] },
        ],
        detail: 'captured 2 hop(s)',
      },
    });
    ipcMocks.cancelCheck.mockReset().mockResolvedValue(undefined);
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
    toastMocks.info.mockReset();
  });

  it('renders sections in the confirmed order without native title attributes and loads local environment', async () => {
    const { container } = render(<NetworkDiagnosticsSection />);

    expect(await screen.findByText('en0')).toBeInTheDocument();
    expect(screen.getByText('192.168.1.42')).toBeInTheDocument();
    expect(screen.getByText('http://***@127.0.0.1:7890/')).toBeInTheDocument();
    expect(screen.queryByText('awdl0')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'settings.network.environment.showLinkLocal' }));
    expect(screen.getByText('awdl0')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'settings.network.environment.hideLinkLocal' }));
    expect(screen.queryByText('awdl0')).not.toBeInTheDocument();
    expect(ipcMocks.getEnvironment).toHaveBeenCalledWith(false, undefined);

    const headings = Array.from(container.querySelectorAll('h3')).map((el) => el.textContent);
    expect(headings).toEqual([
      'settings.network.selfCheck.title',
      'settings.network.environment.title',
      'settings.network.probe.title',
    ]);
    expect(container.querySelector('[data-slot="network-diagnostics"]')).toHaveClass('gap-3');
    expect(container.querySelectorAll('[title]')).toHaveLength(0);
  });

  it('runs local and service self-check and supports querying egress IP', async () => {
    render(<NetworkDiagnosticsSection />);
    await screen.findByText('en0');

    fireEvent.click(screen.getByRole('button', { name: 'settings.network.selfCheck.run' }));
    expect(await screen.findByText('settings.network.selfCheck.item.localDns')).toBeInTheDocument();
    expect(screen.getByText('settings.network.selfCheck.item.updater')).toBeInTheDocument();
    expect(screen.getByText('settings.network.selfCheck.item.aiRoute')).toBeInTheDocument();
    expect(ipcMocks.runSelfCheck).toHaveBeenCalledTimes(1);

    ipcMocks.getEnvironment.mockResolvedValueOnce({
      interfaces: [{ name: 'en0', ipv4: ['192.168.1.42'], ipv6: [] }],
      proxies: [],
      egressIp: {
        status: 'passed',
        ip: '203.0.113.48',
        latencyMs: 135,
        source: 'api.ipify.org',
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.network.environment.queryEgressIp' }));
    expect(await screen.findByText('203.0.113.48')).toBeInTheDocument();
    expect(ipcMocks.getEnvironment).toHaveBeenLastCalledWith(true, expect.stringMatching(/^net-egress-/));
  });

  it('validates custom target input, toggles checks, runs probe, and renders all diagnostic results', async () => {
    render(<NetworkDiagnosticsSection />);
    await screen.findByText('en0');

    const targetInput = screen.getByLabelText('settings.network.probe.targetLabel');
    const portInput = screen.getByLabelText('settings.network.probe.portLabel');
    const runButton = screen.getByRole('button', { name: 'settings.network.probe.run' });

    // Empty target validation
    fireEvent.change(targetInput, { target: { value: '   ' } });
    fireEvent.click(runButton);
    expect(await screen.findByText('settings.network.probe.emptyTarget')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveAttribute('data-variant', 'destructiveSubtle');
    expect(ipcMocks.runProbe).not.toHaveBeenCalled();

    // Invalid port validation
    fireEvent.change(targetInput, { target: { value: 'api.github.com' } });
    fireEvent.change(portInput, { target: { value: '99999' } });
    fireEvent.click(runButton);
    expect(await screen.findByText('settings.network.probe.invalidPort')).toBeInTheDocument();
    expect(ipcMocks.runProbe).not.toHaveBeenCalled();

    // Clearing port input clears error and omits port override so URL/host:port keeps its own port
    fireEvent.change(portInput, { target: { value: '' } });
    expect(screen.queryByText('settings.network.probe.invalidPort')).not.toBeInTheDocument();
    fireEvent.change(targetInput, { target: { value: '192.168.1.1:22' } });
    fireEvent.click(runButton);

    expect(await screen.findByText('settings.network.probe.resultTarget')).toBeInTheDocument();
    expect(screen.getByText('A 20.205.243.168')).toBeInTheDocument();
    expect(screen.getByText('20.205.243.168:443')).toBeInTheDocument();
    expect(screen.getByText('HTTP 200')).toBeInTheDocument();
    expect(screen.getByText('192.168.1.1')).toBeInTheDocument();
    expect(ipcMocks.runProbe).toHaveBeenCalledWith(expect.objectContaining({
      target: '192.168.1.1:22',
      port: undefined,
      checks: { dns: true, tcp: true, ping: true, http: true, traceroute: true },
    }));
  });

  it('ignores stale out-of-order environment responses when refreshing concurrently with egress IP query', async () => {
    render(<NetworkDiagnosticsSection />);
    await screen.findByText('en0');

    let resolveSlowRefresh!: (value: unknown) => void;
    let resolveFastEgress!: (value: unknown) => void;
    ipcMocks.getEnvironment
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSlowRefresh = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFastEgress = resolve; }));

    fireEvent.click(screen.getByRole('button', { name: 'settings.network.environment.refresh' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.network.environment.queryEgressIp' }));

    resolveFastEgress({
      interfaces: [{ name: 'en1', ipv4: ['10.0.0.5'], ipv6: [] }],
      proxies: [],
      egressIp: { status: 'passed', ip: '198.51.100.7', latencyMs: 88, source: 'api.ipify.org' },
    });
    expect(await screen.findByText('en1')).toBeInTheDocument();
    expect(screen.getByText('198.51.100.7')).toBeInTheDocument();

    // Older refresh arrives later and must not overwrite newer interfaces or egress IP
    resolveSlowRefresh({
      interfaces: [{ name: 'stale0', ipv4: ['172.16.0.9'], ipv6: [] }],
      proxies: [],
    });
    await waitFor(() => {
      expect(screen.getByText('en1')).toBeInTheDocument();
    });
    expect(screen.queryByText('stale0')).not.toBeInTheDocument();
    expect(screen.getByText('198.51.100.7')).toBeInTheDocument();
  });

  it('prevents deselecting all probe checks and cancels an in-flight probe when stop is clicked', async () => {
    let resolveProbe!: (value: unknown) => void;
    ipcMocks.runProbe.mockImplementationOnce(() => new Promise((resolve) => {
      resolveProbe = resolve;
    }));

    render(<NetworkDiagnosticsSection />);
    await screen.findByText('en0');

    // Deselect 4 checks leaving only DNS
    fireEvent.click(screen.getByRole('checkbox', { name: 'settings.network.probe.check.tcp' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'settings.network.probe.check.ping' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'settings.network.probe.check.http' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'settings.network.probe.check.traceroute' }));
    // Try deselecting the last remaining check (DNS)
    const dnsCheckbox = screen.getByRole('checkbox', { name: 'settings.network.probe.check.dns' });
    fireEvent.click(dnsCheckbox);
    expect(dnsCheckbox).toBeChecked();
    expect(toastMocks.info).toHaveBeenCalledWith('settings.network.probe.atLeastOneCheck', {
      id: 'network-probe-min-check',
    });

    // Run and cancel
    fireEvent.click(screen.getByRole('button', { name: 'settings.network.probe.run' }));
    const stopButton = await screen.findByRole('button', { name: 'settings.network.action.stop' });
    fireEvent.click(stopButton);
    expect(ipcMocks.cancelCheck).toHaveBeenCalledWith(expect.stringMatching(/^net-probe-/));

    resolveProbe({
      target: 'https://api.github.com',
      host: 'api.github.com',
      port: 443,
      httpUrl: 'https://api.github.com/',
      cancelled: true,
      totalLatencyMs: 50,
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'settings.network.probe.run' })).toBeInTheDocument();
    });
  });

  it('collapses all-timeout traceroute hops by default and expands on click', async () => {
    ipcMocks.runProbe.mockResolvedValueOnce({
      target: 'https://api.github.com',
      host: 'api.github.com',
      port: 443,
      httpUrl: 'https://api.github.com/',
      cancelled: false,
      totalLatencyMs: 20020,
      traceroute: {
        status: 'warning',
        latencyMs: 20017,
        hops: [
          { hop: 1, address: '*', rttsMs: [null, null, null] },
          { hop: 2, address: '*', rttsMs: [null, null, null] },
        ],
        detail: 'traceroute timed out after 20 s (2 hop(s) captured)',
      },
    });

    render(<NetworkDiagnosticsSection />);
    await screen.findByText('en0');

    fireEvent.click(screen.getByRole('button', { name: 'settings.network.probe.run' }));
    expect(await screen.findByText('settings.network.probe.traceroute.allTimeout')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'settings.network.probe.traceroute.showHops' }));
    expect(screen.getByRole('table')).toBeInTheDocument();
  });

  it('localizes structured backend details for self-check, egress IP, and probe failures', async () => {
    ipcMocks.runSelfCheck.mockResolvedValueOnce({
      cancelled: false,
      totalLatencyMs: 300,
      items: [
        {
          id: 'local-dns',
          category: 'localDns',
          label: 'Local network & DNS',
          target: 'github.com · cloudflare.com',
          status: 'passed',
          latencyMs: 12,
          detail: '1 active interface(s); resolved 20.205.243.166 / 104.16.132.229',
        },
        {
          id: 'updater',
          category: 'updater',
          label: 'ShellSpan Update Service',
          target: 'https://github.com/hi-fullmoon/ShellSpan/releases/latest/download/latest.json',
          status: 'failed',
          latencyMs: 140,
          httpStatus: 503,
          detail: 'HTTP 503 · server responded with error',
        },
        {
          id: 'ai-route:openai',
          category: 'aiRoute',
          label: 'OpenAI',
          target: 'https://api.openai.com/v1',
          status: 'passed',
          latencyMs: 180,
          httpStatus: 401,
          detail: 'HTTP 401 · endpoint reachable (checked without API key)',
        },
      ],
    });
    ipcMocks.runProbe.mockResolvedValueOnce({
      target: 'bad.invalid',
      host: 'bad.invalid',
      port: 443,
      httpUrl: 'https://bad.invalid/',
      cancelled: false,
      totalLatencyMs: 120,
      dns: {
        status: 'failed',
        latencyMs: 30,
        ipv4: [],
        ipv6: [],
        detail: 'DNS lookup timed out after 5000 ms',
      },
      tcp: {
        status: 'failed',
        latencyMs: 0,
        detail: 'DNS lookup timed out after 5000 ms',
      },
      ping: {
        status: 'cancelled',
        transmitted: 0,
        received: 0,
        lossPercent: 100,
        detail: 'cancelled',
      },
      http: {
        status: 'failed',
        latencyMs: 80,
        isTls: true,
        finalUrl: 'https://bad.invalid/',
        detail: 'request timed out',
      },
      traceroute: {
        status: 'skipped',
        latencyMs: 1,
        hops: [],
        detail: '`traceroute` is not installed on this system',
      },
    });

    render(<NetworkDiagnosticsSection />);
    await screen.findByText('en0');

    fireEvent.click(screen.getByRole('button', { name: 'settings.network.selfCheck.run' }));
    expect(await screen.findByText('settings.network.selfCheck.detail.dnsResolved')).toBeInTheDocument();
    expect(screen.getByText('settings.network.selfCheck.detail.httpServerError')).toBeInTheDocument();
    expect(screen.getByText('settings.network.selfCheck.detail.httpReachableNoKey')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'settings.network.probe.run' }));
    expect(await screen.findAllByText('settings.network.probe.dns.timedOut')).toHaveLength(2);
    expect(screen.getByText('settings.network.detail.cancelled')).toBeInTheDocument();
    expect(screen.getByText('settings.network.detail.timedOut')).toBeInTheDocument();
    expect(screen.getByText('settings.network.probe.commandUnavailable')).toBeInTheDocument();
  });

  it('frames custom target probe with labeled port InputGroup, dedicated checks row, active quick-fill preset, and dashed empty state', async () => {
    const { container } = render(<NetworkDiagnosticsSection />);
    await screen.findByText('en0');

    const targetInput = screen.getByLabelText('settings.network.probe.targetLabel');
    const portInput = screen.getByLabelText('settings.network.probe.portLabel');
    const portGroup = portInput.closest('[data-slot="input-group"]');

    expect(targetInput).toHaveClass('h-8', 'rounded-lg', 'font-mono', 'text-xs');
    expect(portGroup).not.toBeNull();
    expect(portGroup).toHaveClass('h-8', 'rounded-lg', 'bg-input-surface');
    expect(portGroup?.querySelector('[data-slot="input-group-addon"]')).toHaveTextContent(
      'settings.network.probe.portLabel',
    );
    expect(portInput).toHaveAttribute('data-slot', 'input-group-control');
    expect(portInput).toHaveClass('font-mono', 'text-xs');

    // Quick-fill preset reflects current target and switches cleanly on click
    const githubPreset = screen.getByRole('button', { name: 'api.github.com' });
    const cloudflarePreset = screen.getByRole('button', { name: '1.1.1.1' });
    expect(githubPreset).toHaveClass('bg-muted', 'text-foreground');
    expect(cloudflarePreset).not.toHaveClass('bg-muted');
    fireEvent.click(cloudflarePreset);
    expect(targetInput).toHaveValue('1.1.1.1');
    expect(cloudflarePreset).toHaveClass('bg-muted', 'text-foreground');
    expect(githubPreset).not.toHaveClass('bg-muted');

    // Checks row has visible label and separates checks from quick-fill controls
    const checksGroup = screen.getByRole('group', { name: 'settings.network.probe.checksLabel' });
    expect(checksGroup.parentElement).toHaveTextContent('settings.network.probe.checksLabel');
    expect(checksGroup.parentElement).not.toHaveTextContent('settings.network.probe.quickFill');

    // Empty result panel uses the unified dashed muted empty-state styling
    const emptyPanel = container.querySelector('[data-slot="network-probe-empty"]');
    expect(emptyPanel).not.toBeNull();
    expect(emptyPanel).toHaveClass('border-dashed', 'bg-muted/30', 'text-center');

    // All section action buttons align with the Settings modal's soft button style
    for (const label of [
      'settings.network.selfCheck.run',
      'settings.network.environment.queryEgressIp',
      'settings.network.environment.refresh',
      'settings.network.probe.copySummary',
      'settings.network.probe.run',
    ]) {
      expect(screen.getByRole('button', { name: label })).toHaveAttribute('data-variant', 'soft');
    }
  });
});
