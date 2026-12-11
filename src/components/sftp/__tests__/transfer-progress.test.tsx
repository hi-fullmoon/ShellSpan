import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  TransferProgress,
  displayTransferPath,
  elidePathMiddle,
} from '@/components/sftp/transfer-progress';
import * as elideMiddleModule from '@/lib/elide-middle';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useTransferStore, type TransferOperation } from '@/stores/transferStore';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

const failedUpload: TransferOperation = {
  operationId: 'upload-1',
  kind: 'upload',
  currentPath: '/tmp/apple-touch-icon.png',
  totalBytes: 100,
  processedBytes: 20,
  totalSteps: 1,
  completedSteps: 0,
  status: 'failed',
  error: 'connection lost',
  retry: vi.fn().mockResolvedValue(undefined),
};

describe('TransferProgress', () => {
  beforeEach(() => {
    useTransferStore.setState({ operations: [] });
  });

  it('renders nothing without transfers', () => {
    const { container } = render(<TransferProgress />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows failed uploads as file rows and retries them', async () => {
    const user = userEvent.setup();
    useTransferStore.setState({ operations: [failedUpload] });
    render(
      <TooltipProvider>
        <TransferProgress />
      </TooltipProvider>,
    );

    expect(screen.getByText('apple-touch-icon.png')).toBeInTheDocument();

    await user.hover(screen.getByText('sftp.transfer.uploadFailed'));
    expect(await screen.findByText('connection lost')).toHaveAttribute(
      'data-slot',
      'tooltip-content',
    );

    expect(screen.getByRole('button', { name: 'common.retry' })).toHaveClass(
      'h-6',
    );
    expect(
      screen.getByRole('button', { name: 'sftp.transfer.discard' }),
    ).toHaveClass('h-6');

    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));
    await waitFor(() => expect(failedUpload.retry).toHaveBeenCalledOnce());
  });

  it('shows the delete error in a tooltip on the failure indicator', async () => {
    const user = userEvent.setup();
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        kind: 'delete',
        error: 'permission denied',
        retry: undefined,
      }],
    });
    render(
      <TooltipProvider>
        <TransferProgress />
      </TooltipProvider>,
    );

    await user.hover(screen.getByText('sftp.transfer.failed'));
    expect(await screen.findByText('permission denied')).toHaveAttribute(
      'data-slot',
      'tooltip-content',
    );
  });

  it('discards failed uploads', () => {
    useTransferStore.setState({ operations: [failedUpload] });
    render(<TransferProgress />);

    fireEvent.click(screen.getByRole('button', { name: 'sftp.transfer.discard' }));
    expect(useTransferStore.getState().operations).toHaveLength(0);
  });

  it('uses a compact height for each transfer row', () => {
    useTransferStore.setState({ operations: [failedUpload] });
    render(<TransferProgress />);

    expect(screen.getByText('apple-touch-icon.png').closest('[data-slot="transfer-task-row"]')).toHaveClass('min-h-9');
    expect(screen.getByText('apple-touch-icon.png').closest('[data-slot="transfer-identity"]')).toHaveClass('gap-1');
  });

  it('shows an accessible inline progress bar for active transfers', () => {
    useTransferStore.setState({
      operations: [{ ...failedUpload, status: 'running' }],
    });
    render(<TransferProgress />);

    expect(screen.getByRole('progressbar', { name: '/tmp/apple-touch-icon.png' })).toHaveAttribute('aria-valuenow', '20');
    expect(screen.getByText('20%')).toBeInTheDocument();
    expect(screen.getByText('20%').parentElement).toHaveAttribute('data-slot', 'transfer-progress-bar');
    expect(screen.getByText('20%').parentElement).toHaveClass('@min-[760px]/transfer:w-44', 'shrink-0');
    expect(document.body.querySelector('[data-slot="progress-track"]')).not.toHaveClass('absolute', 'bottom-0');
  });

  it('cancels an active download from its task row', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        kind: 'download',
        status: 'running',
        retry: undefined,
        cancel,
      }],
    });
    render(<TransferProgress />);

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));

    await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(useTransferStore.getState().operations[0]?.status).toBe('cancelling');
  });

  it('uses the download-specific failure message', () => {
    useTransferStore.setState({
      operations: [{ ...failedUpload, kind: 'download' }],
    });
    render(<TransferProgress />);

    expect(screen.getByText('sftp.transfer.downloadFailed')).toBeInTheDocument();
  });

  it('shows remote-to-remote completion after the destination is committed', () => {
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        operationId: 'remote-copy-1',
        kind: 'remote-copy',
        status: 'running',
        completedSteps: 1,
        totalSteps: 1,
        error: undefined,
        retry: undefined,
      }],
    });
    render(<TransferProgress />);

    expect(screen.getByText('1/1')).not.toHaveClass('text-app-success');
    act(() => useTransferStore.getState().markOperationCompleted('remote-copy-1'));
    expect(screen.getByText('1/1')).toHaveClass('text-app-success');
  });

  it('uses the remote-copy-specific failure message', () => {
    useTransferStore.setState({
      operations: [{ ...failedUpload, kind: 'remote-copy' }],
    });
    render(<TransferProgress />);

    expect(screen.getByText('sftp.transfer.remoteCopyFailed')).toBeInTheDocument();
  });

  it('shows a muted transfer speed while bytes are flowing', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      useTransferStore.setState({
        operations: [{
          ...failedUpload,
          status: 'running',
          error: undefined,
          retry: undefined,
          processedBytes: 0,
          totalBytes: 4096,
        }],
      });
      render(<TransferProgress />);
      expect(screen.queryByText('/s', { exact: false })).not.toBeInTheDocument();

      vi.setSystemTime(3_000);
      act(() => {
        useTransferStore.setState((state) => ({
          operations: state.operations.map((op) => ({
            ...op,
            processedBytes: 2048,
          })),
        }));
      });

      const speed = screen.getByText('1.0 KB/s');
      expect(speed).toHaveClass('text-muted-foreground/60');
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides the transfer speed once the transfer completes', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      useTransferStore.setState({
        operations: [{
          ...failedUpload,
          status: 'running',
          error: undefined,
          retry: undefined,
          processedBytes: 0,
          totalBytes: 2048,
        }],
      });
      render(<TransferProgress />);

      vi.setSystemTime(3_000);
      act(() => {
        useTransferStore.setState((state) => ({
          operations: state.operations.map((op) => ({
            ...op,
            processedBytes: 2048,
          })),
        }));
      });
      expect(screen.getByText('1.0 KB/s')).toBeInTheDocument();

      act(() => {
        useTransferStore.getState().markOperationCompleted('upload-1');
      });
      expect(screen.queryByText('1.0 KB/s')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps successful deletes until they are closed manually', () => {
    useTransferStore.setState({
      operations: [
        {
          ...failedUpload,
          kind: 'delete',
          status: 'completed',
          processedBytes: 100,
          completedSteps: 1,
        },
      ],
    });
    render(<TransferProgress />);

    expect(useTransferStore.getState().operations).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'common.close' }));
    expect(useTransferStore.getState().operations).toHaveLength(0);
  });

  it('dims active delete rows without a strikethrough filename', () => {
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        kind: 'delete',
        status: 'running',
        error: undefined,
        retry: undefined,
      }],
    });
    const { container } = render(<TransferProgress />);

    const pathEl = container.querySelector('[data-slot="transfer-path"]');
    expect(pathEl).toHaveTextContent('/tmp/apple-touch-icon.png');
    expect(pathEl).toHaveClass('text-app-text/70');
    expect(pathEl).not.toHaveClass('text-destructive', 'line-through');
  });

  it('dims a completed delete row to the muted foreground color', () => {
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        kind: 'delete',
        status: 'completed',
        error: undefined,
        retry: undefined,
      }],
    });
    const { container } = render(<TransferProgress />);

    const pathEl = container.querySelector('[data-slot="transfer-path"]');
    expect(pathEl).toHaveTextContent('/tmp/apple-touch-icon.png');
    expect(pathEl).toHaveClass('text-muted-foreground/70');
    expect(pathEl).not.toHaveClass('text-destructive', 'line-through');
  });

  it('shows the top-level name plus sub-path for scoped folder deletes', () => {
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        kind: 'delete',
        status: 'running',
        error: undefined,
        retry: undefined,
        paths: ['/home/user/proj'],
        currentPath: '/home/user/proj/src/index.ts',
      }],
    });
    const { container } = render(<TransferProgress />);

    const pathEl = container.querySelector('[data-slot="transfer-path"]');
    expect(pathEl).toHaveTextContent('proj/src/index.ts');
    expect(container.querySelector('[data-slot="transfer-path-dir"]')).toHaveTextContent('proj/src/');
  });

  it('uses a trash icon for delete rows', () => {
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        kind: 'delete',
        status: 'running',
        error: undefined,
        retry: undefined,
      }],
    });
    const { container } = render(<TransferProgress />);

    const pathEl = container.querySelector('[data-slot="transfer-path"]')!;
    expect(pathEl).toHaveTextContent('/tmp/apple-touch-icon.png');
    expect(pathEl.closest('[data-slot="transfer-identity"]')!.querySelector('svg.lucide-trash-2')).not.toBeNull();
  });

  it('keeps a normal filename color for non-delete rows', () => {
    useTransferStore.setState({ operations: [failedUpload] });
    render(<TransferProgress />);

    expect(screen.getByText('apple-touch-icon.png')).toHaveClass(
      'text-app-text',
    );
    expect(screen.getByText('apple-touch-icon.png')).not.toHaveClass(
      'text-destructive',
      'line-through',
    );
  });

  it('keeps the compact file icon visually aligned with the filename', () => {
    useTransferStore.setState({ operations: [failedUpload] });
    render(<TransferProgress />);

    const filenameGroup = screen.getByText('apple-touch-icon.png').closest('[data-slot="transfer-identity"]')!;
    expect(filenameGroup).toHaveClass('items-center', 'gap-1');
    expect(filenameGroup.querySelector('svg')).toHaveClass('size-4', 'shrink-0', '-translate-y-px');
  });

  it('places dynamic metrics ahead of the fixed-width progress bar without empty speed placeholders', () => {
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        status: 'running',
        error: undefined,
        retry: undefined,
        processedBytes: 0,
        totalBytes: 58 * 1024 * 1024,
        completedSteps: 1,
        totalSteps: 152,
      }],
    });
    const { container } = render(<TransferProgress />);

    const cluster = container.querySelector('[data-slot="transfer-progress-cluster"]');
    const metricsSlot = container.querySelector('[data-slot="transfer-metrics"]');
    const progressSlot = container.querySelector('[data-slot="transfer-progress-bar"]');
    const bytesSlot = container.querySelector('[data-slot="transfer-bytes"]');
    const speedSlot = container.querySelector('[data-slot="transfer-speed"]');
    const statusSlot = container.querySelector('[data-slot="transfer-status"]');

    expect(cluster).not.toBeNull();
    expect(cluster!.firstElementChild).toBe(metricsSlot);
    expect(cluster!.lastElementChild).toBe(progressSlot);
    expect(progressSlot).toHaveClass('@min-[760px]/transfer:w-44', 'shrink-0');
    expect(bytesSlot).toBeInTheDocument();
    expect(speedSlot).not.toBeInTheDocument();
    expect(statusSlot).toHaveTextContent('1/152 sftp.transfer.items');
  });

  it('omits the redundant 0/1 item count during active single-file byte transfers', () => {
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        status: 'running',
        error: undefined,
        retry: undefined,
        processedBytes: 0,
        totalBytes: 3 * 1024 * 1024,
        completedSteps: 0,
        totalSteps: 1,
      }],
    });
    const { container } = render(<TransferProgress />);

    expect(container.querySelector('[data-slot="transfer-bytes"]')).toHaveTextContent('0 B / 3.0 MB');
    expect(container.querySelector('[data-slot="transfer-status"]')).not.toBeInTheDocument();
  });

  it('renders direction icons matching the transfer kind', () => {
    for (const [kind, selector] of [
      ['upload', 'svg.lucide-upload'],
      ['download', 'svg.lucide-download'],
      ['remote-copy', 'svg.lucide-arrow-left-right'],
    ] as const) {
      useTransferStore.setState({
        operations: [{
          ...failedUpload,
          kind,
          status: 'running',
          error: undefined,
          retry: undefined,
        }],
      });
      const { container, unmount } = render(<TransferProgress />);
      const icon = container.querySelector(`[data-slot="transfer-identity"] ${selector}`);
      expect(icon).not.toBeNull();
      expect(icon).toHaveClass('text-muted-foreground/80');
      unmount();
    }
  });

  it('throttles transfer speed display updates within the display interval', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      useTransferStore.setState({
        operations: [{
          ...failedUpload,
          status: 'running',
          error: undefined,
          retry: undefined,
          processedBytes: 0,
          totalBytes: 100 * 1024,
        }],
      });
      render(<TransferProgress />);

      vi.setSystemTime(2_000);
      act(() => {
        useTransferStore.setState((state) => ({
          operations: state.operations.map((op) => ({ ...op, processedBytes: 1024 })),
        }));
      });
      expect(screen.getByText('1.0 KB/s')).toBeInTheDocument();

      // Within 400ms interval: displayed rate stays steady even as bytes jump.
      vi.setSystemTime(2_100);
      act(() => {
        useTransferStore.setState((state) => ({
          operations: state.operations.map((op) => ({ ...op, processedBytes: 5120 })),
        }));
      });
      expect(screen.getByText('1.0 KB/s')).toBeInTheDocument();

      // Once 400ms elapses, displayed rate refreshes to the smoothed value.
      vi.setSystemTime(2_500);
      act(() => {
        useTransferStore.setState((state) => ({
          operations: state.operations.map((op) => ({ ...op, processedBytes: 25600 })),
        }));
      });
      expect(screen.queryByText('1.0 KB/s')).not.toBeInTheDocument();
      expect(screen.getByText(/\/s$/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows finalizing state without progress bar, speed, or cancel action', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const cancel = vi.fn().mockResolvedValue(undefined);
      useTransferStore.setState({
        operations: [{
          ...failedUpload,
          status: 'running',
          error: undefined,
          retry: undefined,
          cancel,
          processedBytes: 0,
          totalBytes: 2048,
          completedSteps: 0,
          totalSteps: 2,
        }],
      });
      render(<TransferProgress />);

      vi.setSystemTime(3_000);
      act(() => {
        useTransferStore.getState().updateUpload({
          operationId: 'upload-1',
          currentPath: '/tmp/apple-touch-icon.png',
          totalBytes: 2048,
          uploadedBytes: 2048,
          totalSteps: 2,
          completedSteps: 2,
          phase: 'transferring',
        });
      });
      expect(screen.getByRole('progressbar', { name: '/tmp/apple-touch-icon.png' })).toBeInTheDocument();
      expect(screen.getByText('1.0 KB/s')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'common.cancel' })).toBeInTheDocument();

      act(() => {
        useTransferStore.getState().updateUpload({
          operationId: 'upload-1',
          currentPath: '/tmp/apple-touch-icon.png',
          totalBytes: 2048,
          uploadedBytes: 2048,
          totalSteps: 2,
          completedSteps: 2,
          phase: 'finalizing',
        });
      });
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
      expect(screen.queryByText('1.0 KB/s')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'common.cancel' })).not.toBeInTheDocument();
      expect(screen.getByText('2/2')).not.toHaveClass('text-app-success');
      expect(screen.getByText('sftp.transfer.finalizing')).toBeInTheDocument();

      act(() => {
        useTransferStore.getState().markOperationCompleted('upload-1');
      });
      expect(screen.queryByText('sftp.transfer.finalizing')).not.toBeInTheDocument();
      expect(screen.getByText('2/2')).toHaveClass('text-app-success');
      expect(screen.getByRole('button', { name: 'common.close' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows remaining ETA while bytes are transferring and supports batch queue actions', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const retryOne = vi.fn().mockResolvedValue(undefined);
      const retryTwo = vi.fn().mockResolvedValue(undefined);
      useTransferStore.setState({
        operations: [
          {
            ...failedUpload,
            operationId: 'active-1',
            status: 'running',
            error: undefined,
            retry: undefined,
            processedBytes: 0,
            totalBytes: 4096,
          },
          {
            ...failedUpload,
            operationId: 'failed-1',
            currentPath: '/tmp/a.bin',
            status: 'failed',
            retry: retryOne,
          },
          {
            ...failedUpload,
            operationId: 'failed-2',
            currentPath: '/tmp/b.bin',
            status: 'failed',
            retry: retryTwo,
          },
          {
            ...failedUpload,
            operationId: 'cancelled-1',
            currentPath: '/tmp/c.bin',
            status: 'cancelled',
            retry: undefined,
          },
        ],
      });
      const { container } = render(<TransferProgress />);

      vi.setSystemTime(3_000);
      act(() => {
        useTransferStore.setState((state) => ({
          operations: state.operations.map((op) =>
            op.operationId === 'active-1' ? { ...op, processedBytes: 2048 } : op,
          ),
        }));
      });

      expect(container.querySelector('[data-slot="transfer-eta"]')).toHaveTextContent('sftp.transfer.eta');

      fireEvent.click(screen.getByRole('button', { name: 'sftp.transfer.expandQueue' }));
      fireEvent.click(screen.getByRole('button', { name: 'sftp.transfer.retryAll' }));
      expect(retryOne).toHaveBeenCalledOnce();
      expect(retryTwo).toHaveBeenCalledOnce();

      fireEvent.click(screen.getByRole('button', { name: 'sftp.transfer.clearFinished' }));
      expect(useTransferStore.getState().operations.map((op) => op.operationId)).not.toContain('cancelled-1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('excludes failed and finalizing queued operations from Cancel all', () => {
    const cancelFailedOne = vi.fn().mockResolvedValue(undefined);
    const cancelFailedTwo = vi.fn().mockResolvedValue(undefined);
    const cancelFinalizing = vi.fn().mockResolvedValue(undefined);
    useTransferStore.setState({
      operations: [
        {
          ...failedUpload,
          operationId: 'active-1',
          status: 'running',
          error: undefined,
          retry: undefined,
        },
        {
          ...failedUpload,
          operationId: 'failed-1',
          status: 'failed',
          cancel: cancelFailedOne,
        },
        {
          ...failedUpload,
          operationId: 'failed-2',
          status: 'failed',
          cancel: cancelFailedTwo,
        },
        {
          ...failedUpload,
          operationId: 'finalizing-1',
          status: 'running',
          phase: 'finalizing',
          error: undefined,
          retry: undefined,
          cancel: cancelFinalizing,
        },
      ],
    });
    render(<TransferProgress />);

    fireEvent.click(screen.getByRole('button', { name: 'sftp.transfer.expandQueue' }));
    expect(screen.queryByRole('button', { name: 'sftp.transfer.cancelAll' })).not.toBeInTheDocument();
  });

  it('shows relative folder hierarchy for uploads and dims the directory prefix', () => {
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        status: 'running',
        error: undefined,
        retry: undefined,
        route: {
          source: { path: '/Users/alice/projects/web-1210' },
          destination: { host: 'xhlis@d01.lis-china.com:22', path: '/xh22sc/H86/web-1210-bak' },
        },
        paths: ['/xh22sc/H86/web-1210-bak/web-1210'],
        currentPath: '/Users/alice/projects/web-1210/static/pdfjs/cmaps/83pv-RKSJ-H.bcmap',
      }],
    });
    const { container } = render(<TransferProgress />);

    const pathEl = container.querySelector('[data-slot="transfer-path"]');
    const dirEl = container.querySelector('[data-slot="transfer-path-dir"]');
    expect(pathEl).toHaveTextContent('web-1210/static/pdfjs/cmaps/83pv-RKSJ-H.bcmap');
    expect(dirEl).toHaveTextContent('web-1210/static/pdfjs/cmaps/');
    expect(dirEl).toHaveClass('font-normal', 'text-muted-foreground');
    expect(screen.getByRole('progressbar', { name: 'web-1210/static/pdfjs/cmaps/83pv-RKSJ-H.bcmap' })).toBeInTheDocument();
  });

  it('middle-elides long transfer paths when the path container narrows and expands back when widened', () => {
    const measureSpy = vi
      .spyOn(elideMiddleModule, 'measureTextWidth')
      .mockImplementation((text) => text.length * 8);

    const originalResizeObserver = globalThis.ResizeObserver;
    let observerCallback: ResizeObserverCallback | null = null;
    class ControlledResizeObserver implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observerCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = ControlledResizeObserver;

    let currentWidth = 420;
    const clientWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return (this as HTMLElement).getAttribute?.('data-slot') === 'transfer-path-container'
          ? currentWidth
          : 0;
      },
    });

    try {
      useTransferStore.setState({
        operations: [{
          ...failedUpload,
          status: 'running',
          error: undefined,
          retry: undefined,
          route: {
            source: { path: '/Users/alice/projects/web-1210' },
            destination: { host: 'xhlis@d01.lis-china.com:22', path: '/xh22sc/H86/web-1210-bak' },
          },
          currentPath: '/Users/alice/projects/web-1210/static/pdfjs/cmaps/83pv-RKSJ-H.bcmap',
        }],
      });
      const { container } = render(<TransferProgress />);
      const pathEl = container.querySelector('[data-slot="transfer-path"]')!;

      // Wide container shows the complete relative path.
      expect(pathEl).toHaveTextContent('web-1210/static/pdfjs/cmaps/83pv-RKSJ-H.bcmap');
      expect(pathEl).not.toHaveAttribute('data-elided', 'true');

      // Narrow container keeps the head/tail directories and full filename.
      currentWidth = 280;
      act(() => {
        observerCallback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      });
      expect(pathEl).toHaveTextContent('web-1210/…/cmaps/83pv-RKSJ-H.bcmap');
      expect(pathEl).toHaveAttribute('data-elided', 'true');

      // Widening restores the full path without clipping.
      currentWidth = 420;
      act(() => {
        observerCallback?.([] as ResizeObserverEntry[], {} as ResizeObserver);
      });
      expect(pathEl).toHaveTextContent('web-1210/static/pdfjs/cmaps/83pv-RKSJ-H.bcmap');
      expect(pathEl).not.toHaveAttribute('data-elided', 'true');
    } finally {
      measureSpy.mockRestore();
      globalThis.ResizeObserver = originalResizeObserver;
      if (clientWidthDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', clientWidthDescriptor);
      } else {
        delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      }
    }
  });

  it('shrink-wraps the path tooltip trigger, aligns start, and skips redundant tooltips when the full path fits', async () => {
    const user = userEvent.setup();
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        kind: 'delete',
        status: 'completed',
        error: undefined,
        retry: undefined,
        currentPath: '/home/admin/.shellspan-agent-scratch-f217f9cb47cc42cca68507dc7149c9ad',
      }],
    });
    const { container } = render(
      <TooltipProvider delay={0}>
        <TransferProgress />
      </TooltipProvider>,
    );

    const pathContainer = container.querySelector('[data-slot="transfer-path-container"]')!;
    const pathTrigger = container.querySelector('[data-slot="transfer-path"]')!;
    expect(pathContainer).toHaveClass('flex-1', 'min-w-0');
    expect(pathTrigger).toHaveClass('min-w-0', 'max-w-full', 'truncate');
    expect(pathTrigger).not.toHaveClass('flex-1');
    expect(pathTrigger).not.toHaveAttribute('tabindex');

    await user.hover(pathTrigger);
    expect(document.querySelector('[data-slot="tooltip-content"]')).not.toBeInTheDocument();
  });

  it('shows a start-aligned path tooltip when route info or a hidden parent prefix is present', async () => {
    const user = userEvent.setup();
    useTransferStore.setState({
      operations: [{
        ...failedUpload,
        kind: 'delete',
        status: 'running',
        error: undefined,
        retry: undefined,
        paths: ['/home/user/proj'],
        currentPath: '/home/user/proj/src/index.ts',
      }],
    });
    const { container } = render(
      <TooltipProvider delay={0}>
        <TransferProgress />
      </TooltipProvider>,
    );

    const pathTrigger = container.querySelector('[data-slot="transfer-path"]')!;
    expect(pathTrigger).toHaveAttribute('tabindex', '0');

    await user.hover(pathTrigger);
    const tooltip = await waitFor(() => {
      const node = document.querySelector('[data-slot="tooltip-content"]');
      expect(node).not.toBeNull();
      return node!;
    });
    expect(tooltip).toHaveTextContent('/home/user/proj/src/index.ts');
    expect(tooltip).toHaveAttribute('data-align', 'start');
  });
});

describe('displayTransferPath', () => {
  it('shows task-relative path for nested folder uploads and keeps full path for single-file uploads', () => {
    expect(
      displayTransferPath({
        ...failedUpload,
        route: {
          source: { path: 'C:\\Users\\alice\\web-1210' },
          destination: { host: 'host', path: '/srv' },
        },
        paths: ['/srv/web-1210'],
        currentPath: 'C:\\Users\\alice\\web-1210\\static\\cmaps\\83pv.bcmap',
      }),
    ).toBe('web-1210/static/cmaps/83pv.bcmap');

    expect(
      displayTransferPath({
        ...failedUpload,
        route: {
          source: { path: '/Users/alice/releases/app.tar.gz' },
          destination: { host: 'host', path: '/srv' },
        },
        paths: ['/srv/app.tar.gz'],
        currentPath: '/Users/alice/releases/app.tar.gz',
      }),
    ).toBe('/Users/alice/releases/app.tar.gz');
  });

  it('shows task-relative path for folder downloads and full path for single-file downloads', () => {
    expect(
      displayTransferPath({
        ...failedUpload,
        kind: 'download',
        paths: ['/xh22sc/H86/web-1210-bak'],
        currentPath: '/xh22sc/H86/web-1210-bak/static/app.js',
      }),
    ).toBe('web-1210-bak/static/app.js');

    expect(
      displayTransferPath({
        ...failedUpload,
        kind: 'download',
        paths: ['/xh22sc/H86/web-1210-bak/app.js'],
        currentPath: '/xh22sc/H86/web-1210-bak/app.js',
      }),
    ).toBe('/xh22sc/H86/web-1210-bak/app.js');
  });
});

describe('elidePathMiddle', () => {
  const measure = (text: string) => Array.from(text).length;

  it('keeps the full path when it fits', () => {
    expect(elidePathMiddle('web-1210/static/a.js', 30, measure, measure)).toEqual({
      dir: 'web-1210/static/',
      name: 'a.js',
      elided: false,
    });
  });

  it('elides middle directory segments first while preserving the filename', () => {
    const path = '/Users/alice/projects/web-1210/static/cmaps/83pv-RKSJ-H.bcmap';
    const medium = elidePathMiddle(path, 42, measure, measure);
    expect(medium.elided).toBe(true);
    expect(medium.name).toBe('83pv-RKSJ-H.bcmap');
    expect(medium.dir).toContain('…/');
    expect(measure(medium.dir + medium.name)).toBeLessThanOrEqual(42);

    const parentOnly = elidePathMiddle(path, 26, measure, measure);
    expect(parentOnly).toEqual({
      dir: '…/cmaps/',
      name: '83pv-RKSJ-H.bcmap',
      elided: true,
    });

    const absEllipsis = elidePathMiddle(path, 20, measure, measure);
    expect(absEllipsis).toEqual({
      dir: '/…/',
      name: '83pv-RKSJ-H.bcmap',
      elided: true,
    });

    const ellipsisOnly = elidePathMiddle(path, 19, measure, measure);
    expect(ellipsisOnly).toEqual({
      dir: '…/',
      name: '83pv-RKSJ-H.bcmap',
      elided: true,
    });

    const nameOnly = elidePathMiddle(path, 17, measure, measure);
    expect(nameOnly).toEqual({
      dir: '',
      name: '83pv-RKSJ-H.bcmap',
      elided: true,
    });
  });

  it('falls back to character-level middle elision for a single long directory or filename', () => {
    const singleLongDir = elidePathMiddle('very-long-folder-name/app.js', 20, measure, measure);
    expect(singleLongDir.elided).toBe(true);
    expect(singleLongDir.name).toBe('app.js');
    expect(singleLongDir.dir).toMatch(/^.+\….+\/$/);
    expect(measure(singleLongDir.dir + singleLongDir.name)).toBeLessThanOrEqual(20);

    const longFilename = elidePathMiddle('dir/very-long-generated-filename.async.js', 16, measure, measure);
    expect(longFilename.elided).toBe(true);
    expect(longFilename.dir).toBe('');
    expect(longFilename.name).toContain('…');
    expect(longFilename.name.endsWith('.js')).toBe(true);
    expect(measure(longFilename.name)).toBeLessThanOrEqual(16);
  });

  it('handles root and bare names cleanly', () => {
    expect(elidePathMiddle('/', 10, measure, measure)).toEqual({
      dir: '',
      name: '/',
      elided: false,
    });
    expect(elidePathMiddle('scanning...', 20, measure, measure)).toEqual({
      dir: '',
      name: 'scanning...',
      elided: false,
    });
  });
});
