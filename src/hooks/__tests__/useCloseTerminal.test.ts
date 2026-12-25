import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useCloseTerminal } from '../useCloseTerminal';
import { useTerminalStore } from '@/stores/terminalStore';
import { invokeCloseSession } from '@/lib/ipc/tauri';

const mockToastError = vi.fn();

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useToast', () => ({
  useToast: () => ({ error: mockToastError }),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokeCloseSession: vi.fn(),
}));

const initialTerminalState = useTerminalStore.getState();

describe('useCloseTerminal', () => {
  beforeEach(() => {
    useTerminalStore.setState(initialTerminalState, true);
    vi.clearAllMocks();
  });

  it('deduplicates concurrent close requests across old and reconnected session ids', async () => {
    let resolveClose!: () => void;
    vi.mocked(invokeCloseSession).mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveClose = resolve; }),
    );

    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 'Prod', host: 'h', port: 22, username: 'u' });
    store.reconnectSession('s1', { sessionId: 's2', title: 'Prod', host: 'h', port: 22, username: 'u' });

    const { result } = renderHook(() => useCloseTerminal());
    const first = result.current('s1');
    const second = result.current('s2');

    expect(invokeCloseSession).toHaveBeenCalledTimes(1);
    expect(invokeCloseSession).toHaveBeenCalledWith('s2');

    resolveClose();
    await Promise.all([first, second]);

    expect(useTerminalStore.getState().sessions).toEqual([]);
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('resolves session ids from earlier reconnect generations via replacedSessionIds', async () => {
    vi.mocked(invokeCloseSession).mockResolvedValueOnce(undefined);

    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 'Prod', host: 'h', port: 22, username: 'u' });
    store.reconnectSession('s1', { sessionId: 's2', title: 'Prod', host: 'h', port: 22, username: 'u' });
    store.reconnectSession('s2', { sessionId: 's3', title: 'Prod', host: 'h', port: 22, username: 'u' });

    const { result } = renderHook(() => useCloseTerminal());
    await result.current('s1');

    expect(invokeCloseSession).toHaveBeenCalledTimes(1);
    expect(invokeCloseSession).toHaveBeenCalledWith('s3');
    expect(useTerminalStore.getState().sessions).toEqual([]);
    expect(mockToastError).not.toHaveBeenCalled();
  });
});
