import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiFileReferenceMenu } from '../ai-file-reference-menu';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';
import type { AgentSessionTarget } from '@/types/agent-session';

const mocks = vi.hoisted(() => ({
  invokeInspectRemotePath: vi.fn(),
  openHostPath: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ipc/tauri')>();
  return {
    ...actual,
    isTauriRuntime: () => true,
    invokeInspectRemotePath: (...args: unknown[]) => mocks.invokeInspectRemotePath(...args),
  };
});

vi.mock('@/lib/host/host-navigation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/host/host-navigation')>();
  return {
    ...actual,
    openHostPath: (...args: unknown[]) => mocks.openHostPath(...args),
  };
});

describe('AiFileReferenceMenu direct remote sessions', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
    useTerminalStore.setState({ sessions: [], activeSessionId: null });
    useProfileStore.setState({
      profiles: [{
        id: 'prof-175',
        name: 'for-you',
        host: '175.178.66.45',
        port: 22,
        username: 'root',
        authMethod: 'key',
        createdAt: 1,
        updatedAt: 1,
      }],
    });
  });

  afterEach(() => {
    cleanup();
    useProfileStore.setState({ profiles: [] });
  });

  it('reveals remote links and verifies inline paths for direct-* sessions without an open terminal', async () => {
    mocks.invokeInspectRemotePath.mockResolvedValue('file');
    mocks.openHostPath.mockReturnValue(true);

    const directTarget: AgentSessionTarget = {
      kind: 'remote',
      targetId: 'project-remote-prof-175',
      sessionId: 'direct-prof-175',
      profileId: 'prof-175',
      host: '175.178.66.45',
      port: 22,
      username: 'root',
      rootPath: '/apps/for-you',
    };

    const { rerender } = render(
      <AiFileReferenceMenu
        reference={{ path: '/etc/nginx/locations/for-you.conf' }}
        target={directTarget}
      >
        /etc/nginx/locations/for-you.conf
      </AiFileReferenceMenu>,
    );

    fireEvent.click(screen.getByRole('link', { name: '/etc/nginx/locations/for-you.conf' }));
    expect(mocks.openHostPath).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'prof-175', host: '175.178.66.45' }),
      '/etc/nginx/locations',
      expect.objectContaining({
        path: '/etc/nginx/locations',
        entryName: 'for-you.conf',
        routeKey: expect.any(String),
      }),
    );

    rerender(
      <AiFileReferenceMenu
        reference={{ path: '/etc/nginx/locations/for-you.conf' }}
        target={directTarget}
        inlineCode
      >
        /etc/nginx/locations/for-you.conf
      </AiFileReferenceMenu>,
    );

    fireEvent.contextMenu(screen.getByRole('button', { name: '/etc/nginx/locations/for-you.conf' }));
    await waitFor(() => {
      expect(mocks.invokeInspectRemotePath).toHaveBeenCalledWith(
        'direct-prof-175',
        expect.objectContaining({
          host: '175.178.66.45',
          port: 22,
          username: 'root',
        }),
        '/etc/nginx/locations/for-you.conf',
      );
    });
  });
});
