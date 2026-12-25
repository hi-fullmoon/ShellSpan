import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { useSftpStore } from '@/stores/sftpStore';
import { useSftpPaneActions, type UseSftpPaneActionsResult } from '@/hooks/useSftpPaneActions';
import { SftpContent } from '../index';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en-US' }),
}));

vi.mock('@/hooks/useSystemFileDrop', () => ({
  useSystemFileDrop: () => ({ dragActive: false, hoveredSide: null }),
}));

vi.mock('@/hooks/useSftpConnectionOpener', () => ({
  useSftpConnectionOpener: () => ({
    open: vi.fn(),
    verifyHostKey: vi.fn(),
    hostKeyDialog: { open: false },
    closeHostKeyDialog: vi.fn(),
  }),
}));

vi.mock('@/components/ui/split-pane', () => ({
  SplitPane: ({ left, right }: { left: React.ReactNode; right: React.ReactNode }) => (
    <div>
      <div data-testid="left-pane">{left}</div>
      <div data-testid="right-pane">{right}</div>
    </div>
  ),
}));

vi.mock('@/components/sftp/sftp-tab-bar', () => ({
  SftpTabBar: () => <div data-testid="sftp-tab-bar" />,
}));

vi.mock('@/components/sftp/sftp-dnd-context', () => ({
  SftpDndContext: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/sftp/sftp-pane', () => ({
  SftpPane: React.forwardRef<HTMLDivElement, { side: string }>(
    (props, _ref) => <div data-testid={`sftp-pane-${props.side}`} />,
  ),
}));

vi.mock('@/hooks/useSftpConnection', () => ({
  useSftpConnection: () => ({
    loadRemoteDirectory: vi.fn().mockResolvedValue(undefined),
    downloadRemotePaths: vi.fn(),
    invalidatePaneListingCache: vi.fn(),
  }),
}));

vi.mock('@/hooks/useLocalDirectory', () => ({
  useLocalDirectory: () => ({
    loadLocalDirectory: vi.fn().mockResolvedValue(undefined),
    openLocalPath: vi.fn().mockResolvedValue(undefined),
    previewLocalFile: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@/hooks/useSftpPaneActions', () => ({
  useSftpPaneActions: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokeListLocalDirectory: vi.fn().mockResolvedValue({ path: '/local', entries: [] }),
  invokeListRemoteDirectory: vi.fn().mockResolvedValue({ path: '/remote', entries: [] }),
  invokeSupersedeRemoteDirectoryRequest: vi.fn().mockResolvedValue(undefined),
}));

const initialState = useSftpStore.getState();

describe('SftpContent empty right pane actions', () => {
  beforeEach(() => {
    useSftpStore.setState(initialState, true);
    vi.mocked(useSftpPaneActions).mockReturnValue({} as UseSftpPaneActionsResult);
  });

  it('renders local and remote file system buttons without decorative icons', () => {
    useSftpStore.getState().addLocalConnection();
    const connection = useSftpStore.getState().connections[0]!;

    render(
      <SftpContent
        connection={connection}
        newConnectionMenuOpen={false}
        setNewConnectionMenuOpen={vi.fn()}
        tabContextMenu={null}
        setTabContextMenu={vi.fn()}
        openSftpConnection={vi.fn().mockResolvedValue(undefined)}
        verifyHostKey={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const localButton = screen.getByRole('button', { name: 'sftp.source.local' });
    const remoteButton = screen.getByRole('button', { name: 'sftp.source.remote' });

    expect(localButton.querySelector('svg')).toBeNull();
    expect(remoteButton.querySelector('svg')).toBeNull();
  });
});
