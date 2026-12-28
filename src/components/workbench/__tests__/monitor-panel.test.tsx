import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MonitorPanel } from '../monitor-panel';
import { useAppStore } from '@/stores/appStore';
import { useMonitorStore } from '@/stores/monitorStore';
import type { SystemHealth } from '@/types';

const snapshot: SystemHealth = {
  app: {
    pid: 4200,
    rssBytes: 512 * 1024 * 1024,
    vszBytes: 1024 * 1024 * 1024,
    cpuPercent: 18.5,
    threads: 12,
    uptimeSecs: 5400,
  },
  system: {
    totalMemoryBytes: 16 * 1024 * 1024 * 1024,
    usedMemoryBytes: 10 * 1024 * 1024 * 1024,
    freeMemoryBytes: 6 * 1024 * 1024 * 1024,
    memoryUsagePercent: 62.5,
    totalSwapBytes: 2 * 1024 * 1024 * 1024,
    usedSwapBytes: 256 * 1024 * 1024,
    freeSwapBytes: 1792 * 1024 * 1024,
    cpuPercent: 24,
  },
  disk: {
    totalBytes: 512 * 1024 * 1024 * 1024,
    usedBytes: 320 * 1024 * 1024 * 1024,
    freeBytes: 192 * 1024 * 1024 * 1024,
    usagePercent: 62.5,
    mountPoint: '/',
    name: 'Macintosh HD',
  },
  appInfo: {
    version: '2.0.49',
    platform: 'macos',
    arch: 'arm64',
  },
};

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => (
      params
        ? `${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(',')})`
        : key
    ),
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

vi.mock('../remote-health-section', () => ({
  RemoteHealthSection: () => <section>remote-health-layer</section>,
}));

beforeEach(() => {
  useAppStore.setState({ activeSection: 'workbench' });
  useMonitorStore.setState({
    snapshot: undefined,
    history: [],
    status: 'ok',
    loading: false,
    error: undefined,
    lastUpdatedAt: undefined,
    paused: true,
    disconnectEvents: [],
  });
});

describe('MonitorPanel health layers', () => {
  it('shows local monitoring and remote snapshots on one page without redundant sections', () => {
    render(<MonitorPanel />);

    expect(screen.getByText('workbench.monitor.localTitle')).toHaveClass('sr-only');
    expect(screen.queryByText('workbench.monitor.localDescription')).not.toBeInTheDocument();
    expect(screen.getByText('remote-health-layer')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'workbench.monitor.resume' }))
      .toBeInTheDocument();
    expect(screen.getByRole('banner').querySelector('p')).not.toBeNull();
  });

  it('renders header actions with leading icons', () => {
    render(<MonitorPanel />);

    const resume = screen.getByRole('button', { name: 'workbench.monitor.resume' });
    const refresh = screen.getByRole('button', { name: 'common.refresh' });
    expect(resume).toHaveTextContent('workbench.monitor.resume');
    expect(refresh).toHaveTextContent('common.refresh');
    expect(resume.querySelector('[data-icon="inline-start"]')).toBeInTheDocument();
    expect(refresh.querySelector('[data-icon="inline-start"]')).toBeInTheDocument();
  });

  it('omits empty SFTP and disconnect detail regions', () => {
    render(<MonitorPanel />);

    const connectionHeading = screen.getByText('workbench.monitor.connectionHealth');
    const connectionCard = connectionHeading.closest('[data-slot="card"]');

    expect(connectionCard).toBeInTheDocument();
    expect(screen.queryByText('workbench.monitor.noDisconnects')).not.toBeInTheDocument();
    expect(screen.queryByText('workbench.monitor.noSftpConnections')).not.toBeInTheDocument();
    expect(connectionCard).toContainElement(screen.getByText('workbench.monitor.terminalSessions'));
  });

  it('aligns process and system monitoring in one responsive grid', () => {
    useMonitorStore.setState({
      snapshot,
      history: [
        { ts: 1, rssBytes: 480 * 1024 * 1024, cpuPercent: 12 },
        { ts: 2, rssBytes: snapshot.app.rssBytes, cpuPercent: snapshot.app.cpuPercent },
      ],
      lastUpdatedAt: 2,
    });

    render(<MonitorPanel />);

    const overviewHeading = screen.getByText('workbench.monitor.localTitle');
    const connectionHeading = screen.getByText('workbench.monitor.connectionHealth');
    const processCard = screen.getByText('workbench.monitor.appProcess')
      .closest('[data-slot="card"]');
    const systemCard = screen.getByText('workbench.monitor.system')
      .closest('[data-slot="card"]');

    expect(overviewHeading).toHaveClass('sr-only');
    expect(connectionHeading.closest('[data-slot="card"]')).toBeInTheDocument();
    expect(processCard).toBeInTheDocument();
    expect(systemCard).toBeInTheDocument();
    expect(screen.getByText('workbench.monitor.appProcess').querySelector('svg')).toBeNull();
    expect(screen.getByText('workbench.monitor.system').querySelector('svg')).toBeNull();
    expect(connectionHeading.querySelector('svg')).toBeNull();
    expect(processCard).not.toBe(systemCard);
    expect(processCard?.parentElement).toBe(systemCard?.parentElement);
    expect(processCard?.nextElementSibling).toBe(systemCard);
    expect(processCard?.parentElement).toHaveClass('grid', 'items-stretch');
    expect(document.querySelector('[data-slot="workbench-page-content"]')).toHaveClass('gap-3');
    expect(processCard).toHaveClass('@min-[72rem]:col-span-7');
    expect(systemCard).toHaveClass('@min-[72rem]:col-span-5');
    const rssTrend = screen.getByRole('img', { name: 'workbench.monitor.rss' });
    expect(rssTrend).toHaveAttribute('viewBox', '0 0 300 38');
    expect(rssTrend.parentElement).toHaveClass('min-h-28', 'gap-1.5', 'py-2.5');
    expect(screen.getAllByRole('progressbar')).toHaveLength(4);
    expect(document.querySelectorAll('[data-slot="card"]')).toHaveLength(3);
    document.querySelectorAll('[data-slot="card"]').forEach((card) => {
      expect(card).toHaveAttribute('data-radius', 'compact');
      expect(card).toHaveClass('rounded-lg');
    });
    expect(screen.getByText('remote-health-layer')).toBeInTheDocument();
  });

  it('shows RAM share instead of raw virtual memory and deduplicates system CPU precision', () => {
    useMonitorStore.setState({
      snapshot,
      history: [
        { ts: 1, rssBytes: 480 * 1024 * 1024, cpuPercent: 12 },
        { ts: 2, rssBytes: snapshot.app.rssBytes, cpuPercent: snapshot.app.cpuPercent },
      ],
      lastUpdatedAt: 2,
    });

    render(<MonitorPanel />);

    expect(screen.getByText('workbench.monitor.memoryShare')).toBeInTheDocument();
    expect(screen.queryByText('workbench.monitor.vsz')).not.toBeInTheDocument();
    const ramShareValue = screen.getByText('3.1%');
    expect(ramShareValue).toHaveAttribute('tabindex', '0');

    expect(screen.getByText('24.0%')).toBeInTheDocument();
    expect(screen.getByText('workbench.monitor.cpuIdle(percent=76.0)')).toBeInTheDocument();
    expect(screen.queryByText('24%')).not.toBeInTheDocument();

    const diskHint = screen.getByText('· Macintosh HD');
    expect(diskHint).toHaveAttribute('tabindex', '0');
    const diskRow = screen.getByText('workbench.monitor.disk').parentElement;
    expect(diskRow).toContainElement(diskHint);
  });

  it('aligns disconnect list row metrics and scroll height for more than three events', () => {
    useMonitorStore.setState({
      snapshot,
      disconnectEvents: [
        { sessionId: 's1', host: 'host-1', reasonKind: 'transport_disconnect', retryable: true, at: 1000 },
        { sessionId: 's2', host: 'host-2', reasonKind: 'error', retryable: false, at: 2000 },
        { sessionId: 's3', host: 'host-3', reasonKind: 'controller_dropped', retryable: false, at: 3000 },
        { sessionId: 's4', host: 'host-4', reasonKind: 'remote_exit', retryable: false, at: 4000 },
      ],
    });

    render(<MonitorPanel />);

    const disconnectsHeading = screen.getByText('workbench.monitor.recentDisconnects');
    const disconnectsSection = disconnectsHeading.closest('section');
    expect(disconnectsSection).toBeInTheDocument();
    const scrollArea = disconnectsSection?.querySelector('[data-slot="scroll-area"]');
    expect(scrollArea).toHaveClass('h-40');

    const hostRow = screen.getByText('host-4').closest('div.flex');
    expect(hostRow).toHaveClass('py-2.5');
    expect(screen.getByText('host-4')).toHaveClass('leading-4');
    expect(screen.getAllByText('workbench.monitor.notRetryable')).toHaveLength(3);
    expect(screen.getAllByText('workbench.monitor.retryable')).toHaveLength(1);
  });

  it('renders a two-card structural skeleton matching the loaded grid while initial data is loading', () => {
    useMonitorStore.setState({
      snapshot: undefined,
      loading: true,
      paused: false,
      error: undefined,
      refresh: vi.fn().mockResolvedValue(undefined),
    });

    const { container } = render(<MonitorPanel />);

    const skeletonGrid = container.querySelector('[data-slot="monitor-local-skeleton"]');
    expect(skeletonGrid).toBeInTheDocument();
    expect(skeletonGrid).toHaveAttribute('role', 'status');
    expect(skeletonGrid).toHaveAttribute('aria-busy', 'true');
    expect(skeletonGrid).toHaveClass('grid', 'items-stretch', '@min-[72rem]:grid-cols-12');
    expect(container.querySelector('[data-slot="panel-loading-state"]')).toBeNull();

    const processCard = screen.getByText('workbench.monitor.appProcess').closest('[data-slot="card"]');
    const systemCard = screen.getByText('workbench.monitor.system').closest('[data-slot="card"]');
    expect(processCard).toHaveClass('@min-[72rem]:col-span-7');
    expect(systemCard).toHaveClass('@min-[72rem]:col-span-5');
    expect(processCard).toHaveAttribute('data-radius', 'compact');
    expect(systemCard).toHaveAttribute('data-radius', 'compact');
    expect(skeletonGrid?.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(16);
    expect(screen.queryByText('workbench.monitor.noData')).not.toBeInTheDocument();
  });

  it('avoids flashing empty state before the first active poll resolves', () => {
    useMonitorStore.setState({
      snapshot: undefined,
      loading: false,
      paused: false,
      error: undefined,
      refresh: vi.fn().mockResolvedValue(undefined),
    });

    const { container } = render(<MonitorPanel />);

    expect(container.querySelector('[data-slot="monitor-local-skeleton"]')).toBeInTheDocument();
    expect(screen.queryByText('workbench.monitor.noData')).not.toBeInTheDocument();
  });

  it('keeps the paused empty state when monitoring is paused with no snapshot', () => {
    render(<MonitorPanel />);

    expect(screen.getByText('workbench.monitor.noData')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="monitor-local-skeleton"]')).toBeNull();
  });

  it('shows main/webview breakdown and opens the memory detail dialog', () => {
    const detailedSnapshot: SystemHealth = {
      ...snapshot,
      app: {
        ...snapshot.app,
        pid: 46045,
        rssBytes: 630 * 1024 * 1024,
        mainRssBytes: 103 * 1024 * 1024,
        webviewRssBytes: 527 * 1024 * 1024,
        cpuPercent: 6.8,
        threads: 54,
        processes: [
          {
            pid: 46045,
            role: 'main',
            name: 'ShellSpan',
            rssBytes: 103 * 1024 * 1024,
            vszBytes: 400 * 1024 * 1024,
            cpuPercent: 2.1,
            threads: 27,
          },
          {
            pid: 46050,
            role: 'web_content',
            name: 'com.apple.WebKit.WebContent',
            rssBytes: 483 * 1024 * 1024,
            vszBytes: 560 * 1024 * 1024,
            cpuPercent: 3.9,
            threads: 16,
          },
          {
            pid: 46049,
            role: 'gpu',
            name: 'com.apple.WebKit.GPU',
            rssBytes: 39 * 1024 * 1024,
            vszBytes: 120 * 1024 * 1024,
            cpuPercent: 0.7,
            threads: 8,
          },
          {
            pid: 46051,
            role: 'networking',
            name: 'com.apple.WebKit.Networking',
            rssBytes: 5 * 1024 * 1024,
            vszBytes: 80 * 1024 * 1024,
            cpuPercent: 0.1,
            threads: 3,
          },
        ],
      },
    };

    useMonitorStore.setState({
      snapshot: detailedSnapshot,
      history: [
        { ts: 1, rssBytes: 626 * 1024 * 1024, cpuPercent: 5.2 },
        { ts: 2, rssBytes: 630 * 1024 * 1024, cpuPercent: 6.8 },
      ],
      lastUpdatedAt: 2,
    });

    render(<MonitorPanel />);

    expect(
      screen.getByText('workbench.monitor.rssBreakdown(main=103.0 MB,webview=527.0 MB)'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'workbench.monitor.memoryDetails' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('workbench.monitor.memoryDetailsTitle')).toBeInTheDocument();
    expect(within(dialog).getByText('workbench.monitor.memoryDetailsNote')).toBeInTheDocument();
    expect(within(dialog).getByText('com.apple.WebKit.WebContent')).toBeInTheDocument();
    const webContentRow = within(dialog).getByText('46050').closest('tr');
    expect(webContentRow).not.toBeNull();
    expect(within(webContentRow!).getByText('483.0 MB')).toBeInTheDocument();
    const closeButtons = within(dialog).getAllByRole('button', { name: 'common.close' });
    expect(closeButtons.length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getByRole('button', { name: 'workbench.monitor.memoryDetailsExport' }))
      .toBeInTheDocument();
    expect(dialog.querySelector('[data-slot="memory-module-inventory"]')).not.toBeNull();
    expect(dialog.querySelector('[data-slot="memory-module-inventory-header"]'))
      .toHaveClass('min-h-5');
    const legend = dialog.querySelector('[data-slot="memory-segment-legend"]');
    expect(legend).not.toBeNull();
    expect(legend).toHaveClass('grid-cols-2', 'sm:flex-nowrap');
    expect(within(legend as HTMLElement).getByText('workbench.monitor.processRoleShort.webContent'))
      .toBeInTheDocument();
  });

  it('prefers macOS physical footprint in primary display and shows RSS alongside it in details', () => {
    const MIB = 1024 * 1024;
    const footprintSnapshot: SystemHealth = {
      ...snapshot,
      app: {
        ...snapshot.app,
        pid: 66973,
        memoryMetric: 'footprint',
        rssBytes: 619 * MIB,
        mainRssBytes: 109 * MIB,
        webviewRssBytes: 510 * MIB,
        footprintBytes: 960 * MIB,
        mainFootprintBytes: 117 * MIB,
        webviewFootprintBytes: 843 * MIB,
        processes: [
          {
            pid: 66973,
            role: 'main',
            name: 'ShellSpan',
            rssBytes: 109 * MIB,
            footprintBytes: 117 * MIB,
            vszBytes: 400 * MIB,
            cpuPercent: 1.5,
            threads: 20,
          },
          {
            pid: 67698,
            role: 'web_content',
            name: 'com.apple.WebKit.WebContent',
            rssBytes: 510 * MIB,
            footprintBytes: 843 * MIB,
            vszBytes: 900 * MIB,
            cpuPercent: 8.2,
            threads: 10,
          },
        ],
      },
    };

    useMonitorStore.setState({
      snapshot: footprintSnapshot,
      history: [
        { ts: 1, rssBytes: 619 * MIB, footprintBytes: 960 * MIB, metric: 'footprint', cpuPercent: 9.7 },
      ],
      lastUpdatedAt: 1,
    });

    render(<MonitorPanel />);

    expect(screen.getByText('workbench.monitor.footprint')).toBeInTheDocument();
    expect(screen.getByText('960.0 MB')).toBeInTheDocument();
    expect(
      screen.getByText('workbench.monitor.rssBreakdown(main=117.0 MB,webview=843.0 MB)'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'workbench.monitor.memoryDetails' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('workbench.monitor.memoryDetailsTotalFootprint')).toBeInTheDocument();
    expect(within(dialog).getByText('workbench.monitor.memoryDetailsFootprintNote')).toBeInTheDocument();
    expect(within(dialog).getByText('workbench.monitor.processColumn.footprint')).toBeInTheDocument();
    expect(within(dialog).getByText('workbench.monitor.processColumn.rss')).toBeInTheDocument();

    const table = within(dialog).getByRole('table');
    expect(table).toHaveClass('table-fixed');
    expect(table.querySelectorAll('colgroup col')).toHaveLength(7);

    const webContentRow = within(dialog).getByText('67698').closest('tr');
    expect(webContentRow).not.toBeNull();
    expect(within(webContentRow!).getByText('843.0 MB')).toBeInTheDocument();
    expect(within(webContentRow!).getByText('510.0 MB')).toBeInTheDocument();
  });
});
