import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteHealthSection } from '../remote-health-section';
import { useProfileStore } from '@/stores/profileStore';
import { useRemoteHealthStore } from '@/stores/remoteHealthStore';
import type {
  ConnectionProfile,
  RemoteHealthSnapshotResult,
} from '@/types';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, variables?: Record<string, string | number>) => variables
      ? `${key}:${Object.values(variables).join(':')}`
      : key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

const profile: ConnectionProfile = {
  id: 'profile-health',
  name: 'Production',
  host: 'prod.example.com',
  port: 22,
  username: 'root',
  authMethod: 'password',
  createdAt: 0,
  updatedAt: 0,
};

beforeEach(() => {
  useProfileStore.setState({ profiles: [profile], initialized: true });
  useRemoteHealthStore.setState({ entries: {}, selectedProfileId: profile.id });
});

describe('RemoteHealthSection authorization', () => {
  it('keeps heading spacing independent of the collection action height', () => {
    render(<RemoteHealthSection />);

    const title = screen.getByText('remoteHealth.title');
    expect(title.parentElement).toHaveClass('flex', 'flex-col', 'gap-1', 'min-w-0');
    expect(title.parentElement).toContainElement(screen.getByText('remoteHealth.description'));
    expect(title.closest('[data-slot="card-header"]')).toHaveClass(
      'flex', 'flex-col', 'gap-3', '@min-[640px]/remote-health:flex-row', '@min-[640px]/remote-health:items-center',
    );
    const button = screen.getByRole('button', { name: 'remoteHealth.collect' });
    expect(button).toHaveAttribute('data-variant', 'secondary');
    expect(button).toHaveClass('h-8', 'bg-secondary', 'gap-1');
    expect(button).not.toHaveClass('border');
    expect(button.closest('[data-slot="card-action"]')).toHaveClass(
      'shrink-0',
      'self-start',
      '@min-[640px]/remote-health:self-center',
    );
    expect(button.closest('[data-slot="card-action"]')).not.toHaveClass('max-w-[60%]');
  });

  it('shows the profile label instead of its internal ID in the target select', () => {
    render(<RemoteHealthSection />);

    expect(screen.getByText('remoteHealth.title').querySelector('svg')).toBeNull();
    expect(screen.getByText('remoteHealth.title').closest('[data-slot="card"]'))
      .toHaveAttribute('data-radius', 'compact');
    const select = screen.getByRole('combobox', { name: 'remoteHealth.profile' });
    expect(select).toHaveTextContent('Production · root@prod.example.com:22');
    expect(select).not.toHaveTextContent(profile.id);
    expect(select).toHaveClass('w-full', '@min-[640px]/remote-health:w-72');
  });

  it('does not collect until the user approves the one-shot read-only scope', async () => {
    const result: RemoteHealthSnapshotResult = {
      operationId: 'remote-health:test',
      profileId: profile.id,
      status: 'cancelled',
      checkedAt: Date.now(),
      source: {
        kind: 'sshReadOnly',
        commandSetVersion: 'shellspan-read-only-v1',
        profileId: profile.id,
        host: profile.host,
        port: profile.port,
        username: profile.username,
      },
    };
    let resolveCollection: (value: RemoteHealthSnapshotResult) => void = () => {};
    const collect = vi.fn(() => new Promise<RemoteHealthSnapshotResult>((resolve) => {
      resolveCollection = resolve;
    }));
    useRemoteHealthStore.setState({ collect });
    render(<RemoteHealthSection />);

    const collectButton = screen.getByRole('button', { name: 'remoteHealth.collect' });
    expect(collectButton).toHaveClass('h-8');
    expect(collectButton.closest('[data-slot="card-footer"]')).toBeNull();
    expect(collectButton.closest('[data-slot="card-action"]')).toBeInTheDocument();
    expect(collectButton.closest('[data-slot="remote-health-section-actions"]'))
      .toBeInTheDocument();
    expect(document.querySelector('[data-slot="remote-health-actions"]')).toBeNull();
    fireEvent.click(collectButton);
    expect(collect).not.toHaveBeenCalled();

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveClass('max-w-md', 'max-h-[min(720px,calc(100vh-2rem))]', 'overflow-hidden');
    expect(dialog.querySelector('[data-slot="alert"]')).toBeNull();
    const details = dialog.querySelector('[data-slot="remote-health-authorization-details"]');
    expect(details?.tagName).toBe('DL');
    expect(details).toHaveClass(
      'grid',
      'grid-cols-[auto_minmax(0,1fr)]',
      'border-app-border/80',
      'bg-app-surface-muted/45',
    );
    expect(details?.querySelectorAll('dt')).toHaveLength(3);
    expect(details?.querySelectorAll('dd')).toHaveLength(3);
    expect(within(dialog).getByText('common.host')).toBeInTheDocument();
    expect(within(dialog).getByText('root@prod.example.com:22')).toBeInTheDocument();
    expect(within(dialog).getByText('remoteHealth.authorization.mode')).toBeInTheDocument();
    expect(within(dialog).getByText('remoteHealth.authorization.scopeTitle')).toBeInTheDocument();
    expect(within(dialog).getByText('remoteHealth.authorization.scopeLabel')).toBeInTheDocument();
    expect(within(dialog).getByText('remoteHealth.authorization.scope')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'common.cancel' })).toHaveClass('h-8');
    const confirm = within(dialog).getByRole('button', {
      name: 'remoteHealth.authorization.confirm',
    });
    expect(confirm).toHaveClass('h-8');
    expect(confirm.querySelector('[data-slot="spinner"]')?.parentElement?.closest('[aria-hidden="true"]')).toBeInTheDocument();
    fireEvent.click(confirm);

    await waitFor(() => expect(collect).toHaveBeenCalledOnce());
    expect(collect).toHaveBeenCalledWith(profile, true);
    const pendingConfirm = within(dialog).getByRole('button', {
      name: 'remoteHealth.preparing',
    });
    expect(pendingConfirm).toBeDisabled();
    expect(pendingConfirm).toHaveAttribute('aria-busy', 'true');
    expect(pendingConfirm.querySelector('[data-slot="spinner"]')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'common.cancel' })).toBeDisabled();

    act(() => useRemoteHealthStore.setState({
      entries: {
        [profile.id]: {
          profileId: profile.id,
          phase: 'collecting',
          operationId: 'remote-health:test',
        },
      },
    }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'common.cancel' })).toBeEnabled();

    await act(async () => resolveCollection(result));
  });

  it('uses the single collection control to cancel while collecting', () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    useRemoteHealthStore.setState({
      cancel,
      entries: {
        [profile.id]: {
          profileId: profile.id,
          phase: 'collecting',
          operationId: 'remote-health:test',
        },
      },
    });

    render(<RemoteHealthSection />);

    const cancelButton = screen.getByRole('button', { name: 'common.cancel' });
    const sectionActions = cancelButton.closest<HTMLElement>(
      '[data-slot="remote-health-section-actions"]',
    );
    const collectionActions = cancelButton.closest<HTMLElement>(
      '[data-slot="remote-health-collection-actions"]',
    );

    expect(sectionActions).toBeInTheDocument();
    expect(collectionActions).toBeInTheDocument();
    expect(collectionActions).toHaveClass('flex', 'shrink-0', 'flex-nowrap');
    expect(collectionActions).toContainElement(cancelButton);
    expect(collectionActions?.querySelectorAll('button')).toHaveLength(1);
    expect(cancelButton).toBeEnabled();
    expect(cancelButton).toHaveClass('h-8');
    expect(cancelButton.querySelector('[data-slot="spinner"]')).toBeInTheDocument();
    expect(sectionActions).toContainElement(collectionActions);
    expect(cancelButton.closest('[data-slot="remote-health-actions"]')).toBeNull();

    fireEvent.click(cancelButton);
    expect(cancel).toHaveBeenCalledWith(profile.id);

    act(() => useRemoteHealthStore.setState({
      entries: {
        [profile.id]: {
          profileId: profile.id,
          phase: 'cancelling',
          operationId: 'remote-health:test',
        },
      },
    }));
    expect(screen.getByRole('button', { name: 'remoteHealth.cancelling' })).toBe(cancelButton);
    expect(cancelButton).toBeDisabled();
    expect(collectionActions?.querySelectorAll('button')).toHaveLength(1);
  });

  it('renders a centered empty panel with metric previews instead of an alert before collection', () => {
    render(<RemoteHealthSection />);

    const emptyPanel = document.querySelector<HTMLElement>('[data-slot="remote-health-empty"]');
    expect(emptyPanel).toBeInTheDocument();
    expect(emptyPanel).toHaveClass('border-dashed', 'text-center');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(within(emptyPanel!).getByText('remoteHealth.empty')).toBeInTheDocument();
    expect(within(emptyPanel!).getByText('remoteHealth.emptyDescription')).toBeInTheDocument();

    const previews = emptyPanel!.querySelector<HTMLElement>('[data-slot="remote-health-metric-previews"]');
    expect(previews).toBeInTheDocument();
    const badges = previews!.querySelectorAll<HTMLElement>('[data-slot="badge"]');
    expect(badges).toHaveLength(4);
    expect(Array.from(badges).map((badge) => badge.textContent)).toEqual([
      'workbench.monitor.cpu',
      'workbench.monitor.memory',
      'workbench.monitor.disk',
      'remoteHealth.loadShort',
    ]);
    for (const badge of badges) {
      expect(badge).toHaveClass('gap-1');
    }

    act(() => useRemoteHealthStore.setState({
      entries: {
        [profile.id]: {
          profileId: profile.id,
          phase: 'collecting',
          operationId: 'remote-health:test',
        },
      },
    }));
    expect(within(emptyPanel!).getByText('remoteHealth.collecting')).toBeInTheDocument();
    expect(emptyPanel!.querySelector('[data-slot="spinner"]')).toBeInTheDocument();
  });

  it('renders the no-profile empty panel without metric previews when no connections exist', () => {
    useProfileStore.setState({ profiles: [], initialized: true });
    useRemoteHealthStore.setState({ entries: {}, selectedProfileId: undefined });
    render(<RemoteHealthSection />);

    const emptyPanel = document.querySelector<HTMLElement>('[data-slot="remote-health-empty"]');
    expect(emptyPanel).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(within(emptyPanel!).getByText('remoteHealth.noProfile')).toBeInTheDocument();
    expect(within(emptyPanel!).getByText('remoteHealth.noProfileDescription')).toBeInTheDocument();
    expect(emptyPanel!.querySelector('[data-slot="remote-health-metric-previews"]')).toBeNull();
  });

  it('shows the disk mount point in the card header instead of mixing it into the usage detail', () => {
    const checkedAt = Date.now();
    useRemoteHealthStore.setState({
      entries: {
        [profile.id]: {
          profileId: profile.id,
          phase: 'idle',
          snapshotCheckedAt: checkedAt,
          snapshotSource: {
            kind: 'sshReadOnly',
            commandSetVersion: 'shellspan-read-only-v1',
            profileId: profile.id,
            host: profile.host,
            port: profile.port,
            username: profile.username,
          },
          snapshot: {
            system: {
              osFamily: 'linux',
              osVersion: 'TencentOS Server 4.4',
              hostname: 'VM-0-3-tencentos',
              kernelVersion: '6.6.110-42.4.tl4.x86_64',
              architecture: 'x86_64',
              cpuCount: 2,
              uptimeSecs: 6_000_000,
            },
            cpu: { usagePercent: 2.0 },
            memory: {
              totalBytes: 3_865_470_566,
              usedBytes: 1_610_612_736,
              availableBytes: 2_254_857_830,
              usagePercent: 42.7,
            },
            disk: {
              totalBytes: 21_367_462_297,
              usedBytes: 11_489_037_516,
              availableBytes: 9_878_424_781,
              usagePercent: 54.0,
              mountPoint: '/',
            },
            load: { oneMinute: 0, fiveMinutes: 0, fifteenMinutes: 0 },
          },
        },
      },
    });

    render(<RemoteHealthSection />);

    const diskLabel = screen.getByText('workbench.monitor.disk');
    const diskCard = diskLabel.closest<HTMLElement>('[data-slot="card"]');
    expect(diskCard).toBeInTheDocument();
    const diskHeader = diskCard!.querySelector<HTMLElement>('[data-slot="card-header"]');
    const diskContent = diskCard!.querySelector<HTMLElement>('[data-slot="card-content"]');
    expect(diskHeader).toHaveTextContent('workbench.monitor.disk· /');
    expect(diskContent).toHaveTextContent('54.0%');
    expect(diskContent).toHaveTextContent('10.7 GB / 19.9 GB');
    expect(diskContent?.textContent).not.toContain('/ ·');
  });

});
