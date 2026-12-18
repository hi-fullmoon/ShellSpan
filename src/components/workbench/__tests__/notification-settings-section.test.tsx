import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationSettingsSection } from '../notification-settings-section';
import { useAppStore } from '@/stores/appStore';

const ipcMocks = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(),
  getStatus: vi.fn(),
  requestPermission: vi.fn(),
  sendNotification: vi.fn(),
  openSystemSettings: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ipc/tauri')>()),
  isTauriRuntime: ipcMocks.isTauriRuntime,
  invokeGetDesktopNotificationStatus: ipcMocks.getStatus,
  invokeRequestDesktopNotificationPermission: ipcMocks.requestPermission,
  invokeSendDesktopNotification: ipcMocks.sendNotification,
  invokeOpenSystemNotificationSettings: ipcMocks.openSystemSettings,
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

describe('NotificationSettingsSection', () => {
  beforeEach(() => {
    ipcMocks.isTauriRuntime.mockReturnValue(true);
    ipcMocks.getStatus.mockReset().mockResolvedValue({
      supported: true,
      permission: 'granted',
      canRequestPermission: false,
      canOpenSystemSettings: true,
      platform: 'windows',
    });
    ipcMocks.requestPermission.mockReset().mockResolvedValue({
      supported: true,
      permission: 'granted',
      canRequestPermission: false,
      canOpenSystemSettings: true,
      platform: 'windows',
    });
    ipcMocks.sendNotification.mockReset().mockResolvedValue(undefined);
    ipcMocks.openSystemSettings.mockReset().mockResolvedValue(undefined);
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
    toastMocks.info.mockReset();

    useAppStore.setState({
      notificationsEnabled: true,
      notificationTriggerPolicy: 'whenUnfocusedOrHidden',
      aiNotifyApproval: true,
      aiNotifyQuestion: true,
      aiNotifySudo: true,
      aiNotifyCompleted: true,
      aiNotifyFailed: true,
      terminalCommandNotificationThresholdSec: 10,
      sftpCompletionNotification: true,
    });
  });

  it('loads OS permission status, exposes readable select labels, and toggles preferences', async () => {
    render(<NotificationSettingsSection />);

    expect(await screen.findByText('settings.notifications.permission.granted')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');

    const policySelect = screen.getByRole('combobox', { name: 'settings.notifications.triggerPolicy' });
    expect(policySelect).toHaveTextContent(/^settings\.notifications\.triggerPolicy\.whenUnfocusedOrHidden$/);

    const terminalSelect = screen.getByRole('combobox', { name: 'terminal.commandBlock.notifications' });
    expect(terminalSelect).toHaveTextContent(/^terminal\.commandBlock\.thresholdSeconds$/);

    const approvalToggle = screen.getByRole('switch', { name: 'settings.notifications.ai.approval' });
    expect(approvalToggle).toBeChecked();
    fireEvent.click(approvalToggle);
    expect(useAppStore.getState().aiNotifyApproval).toBe(false);

    const masterToggle = screen.getByRole('switch', { name: 'settings.notifications.enabled' });
    fireEvent.click(masterToggle);
    expect(useAppStore.getState().notificationsEnabled).toBe(false);
    expect(screen.getByRole('button', { name: 'settings.notifications.sendTest' })).toBeDisabled();
    expect(screen.getByText('settings.notifications.permission.disabled')).toBeInTheDocument();
    const ruleGroups = document.querySelector('[data-slot="notification-rule-groups"]');
    expect(ruleGroups).toHaveAttribute('data-inactive', 'true');
    expect(ruleGroups).not.toHaveClass('opacity-65');
    expect(ruleGroups).not.toHaveClass('hover:opacity-100');
    expect(ruleGroups).not.toHaveClass('focus-within:opacity-100');
  });

  it('sends a test desktop notification and opens system notification settings', async () => {
    render(<NotificationSettingsSection />);

    const openSettingsButton = await screen.findByRole('button', {
      name: 'settings.notifications.openSystemSettings',
    });
    fireEvent.click(openSettingsButton);
    await waitFor(() => {
      expect(ipcMocks.openSystemSettings).toHaveBeenCalledTimes(1);
    });

    const testButton = screen.getByRole('button', { name: 'settings.notifications.sendTest' });
    fireEvent.click(testButton);
    await waitFor(() => {
      expect(ipcMocks.sendNotification).toHaveBeenCalledWith({
        title: 'settings.notifications.testTitle',
        body: 'settings.notifications.testBody',
        target: { type: 'settings', settingsSection: 'notifications' },
        urgency: 'normal',
      });
    });
    expect(toastMocks.success).not.toHaveBeenCalled();
  });

  it('requests permission when status reports prompt', async () => {
    ipcMocks.getStatus.mockResolvedValueOnce({
      supported: true,
      permission: 'prompt',
      canRequestPermission: true,
      canOpenSystemSettings: true,
      platform: 'macos',
    });

    render(<NotificationSettingsSection />);

    const requestButton = await screen.findByRole('button', {
      name: 'settings.notifications.requestPermission',
    });
    fireEvent.click(requestButton);
    await waitFor(() => {
      expect(ipcMocks.requestPermission).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText('settings.notifications.permission.granted')).toBeInTheDocument();
  });

  it('refreshes permission status automatically when the window regains focus without flashing busy controls', async () => {
    let resolveFocusRefresh!: (value: {
      supported: boolean;
      permission: 'granted';
      canRequestPermission: boolean;
      canOpenSystemSettings: boolean;
      platform: 'windows';
    }) => void;
    ipcMocks.getStatus
      .mockResolvedValueOnce({
        supported: true,
        permission: 'denied',
        canRequestPermission: false,
        canOpenSystemSettings: true,
        platform: 'windows',
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveFocusRefresh = resolve;
      }));

    render(<NotificationSettingsSection />);

    expect(await screen.findByText('settings.notifications.permission.denied')).toBeInTheDocument();

    fireEvent.focus(window);

    expect(screen.getByText('settings.notifications.permission.denied')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.notifications.recheckPermission' })).toBeEnabled();

    resolveFocusRefresh({
      supported: true,
      permission: 'granted',
      canRequestPermission: false,
      canOpenSystemSettings: true,
      platform: 'windows',
    });

    expect(await screen.findByText('settings.notifications.permission.granted')).toBeInTheDocument();
    expect(ipcMocks.getStatus).toHaveBeenCalledTimes(2);
  });

  it('keeps the status badge stable and defers busy button state until a recheck is actually slow', async () => {
    let resolveRecheck!: (value: {
      supported: boolean;
      permission: 'granted';
      canRequestPermission: boolean;
      canOpenSystemSettings: boolean;
      platform: 'windows';
    }) => void;
    let resolveSendTest!: () => void;

    ipcMocks.getStatus
      .mockResolvedValueOnce({
        supported: true,
        permission: 'granted',
        canRequestPermission: false,
        canOpenSystemSettings: true,
        platform: 'windows',
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRecheck = resolve;
      }));
    ipcMocks.sendNotification.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveSendTest = resolve;
    }));

    render(<NotificationSettingsSection />);

    expect(await screen.findByText('settings.notifications.permission.granted')).toBeInTheDocument();

    const recheckButton = screen.getByRole('button', { name: 'settings.notifications.recheckPermission' });
    expect(recheckButton.querySelector('[data-slot="stable-action-label"]')).toHaveAttribute(
      'data-reserve-label',
      'settings.notifications.permission.checking',
    );

    const testButton = screen.getByRole('button', { name: 'settings.notifications.sendTest' });
    expect(testButton.querySelector('[data-slot="stable-action-label"]')).toHaveAttribute(
      'data-reserve-label',
      'settings.notifications.sendingTest',
    );

    fireEvent.click(recheckButton);

    // Immediately after clicking, avoid flashing disabled/busy state for fast IPC replies.
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'false');
    expect(recheckButton).toBeEnabled();
    expect(recheckButton).toHaveTextContent('settings.notifications.recheckPermission');

    await waitFor(() => {
      expect(recheckButton).toBeDisabled();
    });
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('settings.notifications.permission.granted')).toBeInTheDocument();
    expect(recheckButton).toHaveTextContent('settings.notifications.permission.checking');
    expect(recheckButton.querySelector('[data-slot="stable-action-label"]')).toHaveAttribute(
      'data-reserve-label',
      'settings.notifications.recheckPermission',
    );

    resolveRecheck({
      supported: true,
      permission: 'granted',
      canRequestPermission: false,
      canOpenSystemSettings: true,
      platform: 'windows',
    });

    await waitFor(() => {
      expect(recheckButton).toBeEnabled();
    });
    expect(recheckButton).toHaveTextContent('settings.notifications.recheckPermission');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'false');
    expect(toastMocks.success).toHaveBeenCalledWith(
      'settings.notifications.permissionAnnouncement',
      { id: 'notification-permission-status' },
    );

    fireEvent.click(testButton);

    expect(testButton).toBeDisabled();
    expect(testButton).toHaveTextContent('settings.notifications.sendingTest');
    expect(testButton.querySelector('[data-slot="stable-action-label"]')).toHaveAttribute(
      'data-reserve-label',
      'settings.notifications.sendTest',
    );

    resolveSendTest();

    await waitFor(() => {
      expect(testButton).toBeEnabled();
    });
    expect(testButton).toHaveTextContent('settings.notifications.sendTest');
  });

  it('does not flash busy state on fast manual rechecks and reports deduplicated status feedback', async () => {
    ipcMocks.getStatus
      .mockResolvedValueOnce({
        supported: true,
        permission: 'granted',
        canRequestPermission: false,
        canOpenSystemSettings: true,
        platform: 'windows',
      })
      .mockResolvedValueOnce({
        supported: true,
        permission: 'denied',
        canRequestPermission: false,
        canOpenSystemSettings: true,
        platform: 'windows',
      })
      .mockRejectedValueOnce(new Error('registry unavailable'));

    render(<NotificationSettingsSection />);

    expect(await screen.findByText('settings.notifications.permission.granted')).toBeInTheDocument();
    expect(toastMocks.success).not.toHaveBeenCalled();
    expect(toastMocks.error).not.toHaveBeenCalled();

    const recheckButton = screen.getByRole('button', { name: 'settings.notifications.recheckPermission' });
    fireEvent.click(recheckButton);

    expect(recheckButton).toBeEnabled();
    expect(recheckButton).toHaveTextContent('settings.notifications.recheckPermission');

    expect(await screen.findByText('settings.notifications.permission.denied')).toBeInTheDocument();
    expect(toastMocks.error).toHaveBeenCalledWith(
      'settings.notifications.permissionAnnouncement',
      { id: 'notification-permission-status' },
    );

    fireEvent.click(recheckButton);
    await waitFor(() => {
      expect(toastMocks.error).toHaveBeenCalledWith(
        'settings.notifications.permissionCheckFailed',
        { id: 'notification-permission-status' },
      );
    });
  });

  it('hides the permission check button and unknown badge when the platform cannot query or request permission', async () => {
    ipcMocks.getStatus.mockResolvedValueOnce({
      supported: true,
      permission: 'unknown',
      canRequestPermission: false,
      canOpenSystemSettings: true,
      platform: 'macos',
    });

    render(<NotificationSettingsSection />);

    expect(await screen.findByRole('button', { name: 'settings.notifications.openSystemSettings' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.notifications.recheckPermission' })).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.notifications.sendTest' })).toBeEnabled();

    fireEvent.click(screen.getByRole('switch', { name: 'settings.notifications.enabled' }));
    expect(screen.getByText('settings.notifications.permission.disabled')).toBeInTheDocument();
  });
});
