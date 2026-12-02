import { beforeAll, describe, expect, it } from 'vitest';
import { initI18n, t } from '@/locales';
import {
  formatTerminalStatusLine,
  isTransportDisconnectMessage,
  normalizeTerminalStatusMessage,
} from '../terminal';

describe('terminal status formatting', () => {
  beforeAll(async () => {
    await initI18n('zh-CN');
  });

  it('identifies SSH transport disconnect error messages', () => {
    expect(isTransportDisconnectMessage(
      'failed to read remote output: ssh transport disconnected (possible network jitter, idle timeout, or remote-side close): transport read',
    )).toBe(true);
    expect(isTransportDisconnectMessage('Connection reset by peer')).toBe(true);
    expect(isTransportDisconnectMessage('broken pipe')).toBe(true);
    expect(isTransportDisconnectMessage('authentication failed')).toBe(false);
    expect(isTransportDisconnectMessage(undefined)).toBe(false);
  });

  it('normalizes raw transport disconnect messages to a concise localized message', () => {
    const raw = 'failed to read remote output: ssh transport disconnected (possible network jitter, idle timeout, or remote-side close): transport read';
    expect(normalizeTerminalStatusMessage(raw)).toBe(t('terminal.message.transportDisconnected'));
    expect(formatTerminalStatusLine('error', raw)).toContain(t('terminal.message.transportDisconnected'));
    expect(formatTerminalStatusLine('error', raw)).not.toContain('transport read');
  });

  it('preserves ordinary status and error messages', () => {
    expect(normalizeTerminalStatusMessage('shell ready')).toBe(t('terminal.message.shellReady'));
    expect(normalizeTerminalStatusMessage('permission denied')).toBe('permission denied');
  });
});
