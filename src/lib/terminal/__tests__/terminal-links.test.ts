import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalSession } from '@/stores/terminalStore';

vi.mock('@/lib/ipc/tauri', async (importActual) => ({
  ...await importActual<typeof import('@/lib/ipc/tauri')>(),
  invokeRevealPath: vi.fn().mockResolvedValue(undefined),
}));

import { invokeRevealPath } from '@/lib/ipc/tauri';
import { openTerminalFileLink } from '../terminal-links';

const localSession = {
  sessionId: 'local-1',
  title: 'local',
  host: 'local',
  port: 0,
  username: 'user',
  status: 'connected',
} as TerminalSession;

describe('openTerminalFileLink UNC path protection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    '\\\\attacker.com\\share\\file.txt',
    '//attacker.com/share/file.txt',
    '/\\attacker.com\\share\\file.txt:10',
    '\\/attacker.com/share/file.txt:10:2',
  ])('rejects UNC-like link path %s without invoking reveal', async (linkText) => {
    await expect(openTerminalFileLink(localSession, linkText)).resolves.toBe(false);
    expect(invokeRevealPath).not.toHaveBeenCalled();
  });

  it('reveals ordinary absolute local file paths', async () => {
    await expect(openTerminalFileLink(localSession, '/tmp/example.txt:12')).resolves.toBe(true);
    expect(invokeRevealPath).toHaveBeenCalledWith('/tmp/example.txt');
  });
});
