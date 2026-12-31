import { describe, expect, it } from 'vitest';
import {
  buildInlineTerminalContext,
  classifyInlineCommandSafety,
  computeCommandWordDiff,
  extractStreamingCommandPreview,
} from '../inline-ai';
import { appendTerminalOutput, clearTerminalOutput } from '../terminal-output-buffer';

describe('terminal inline AI helpers', () => {
  it('classifies commands using deterministic local safety checks', () => {
    expect(classifyInlineCommandSafety('ss -tlnp')).toBe('readOnly');
    expect(classifyInlineCommandSafety('systemctl status rsyslog')).toBe('readOnly');
    expect(classifyInlineCommandSafety('journalctl -u sshd -n 20')).toBe('readOnly');
    expect(classifyInlineCommandSafety("echo 'hello world'")).toBe('normal');
    expect(classifyInlineCommandSafety('journalctl -u sshd | grep Failed')).toBe('normal');
    expect(classifyInlineCommandSafety('firewall-cmd --reload')).toBe('caution');
    expect(classifyInlineCommandSafety('rm -rf /tmp/old')).toBe('caution');
    expect(classifyInlineCommandSafety('ls -la\nrm -rf /tmp/x')).toBe('invalid');
    expect(classifyInlineCommandSafety('   ')).toBe('invalid');
  });

  it('computes coalesced word-level diffs for follow-up refinements', () => {
    const parts = computeCommandWordDiff(
      'journalctl -u sshd --since "24 hours ago" | head -n 10',
      'journalctl -u sshd --since "1 hour ago" | head -n 20',
    );
    expect(parts.filter((part) => part.type === 'del').map((part) => part.text).join('')).toContain('24');
    expect(parts.filter((part) => part.type === 'add').map((part) => part.text).join('')).toContain('1');
    expect(parts.filter((part) => part.type === 'add').map((part) => part.text).join('')).toContain('20');
    expect(
      parts
        .filter((part) => part.type !== 'del')
        .map((part) => part.text)
        .join(''),
    ).toBe('journalctl -u sshd --since "1 hour ago" | head -n 20');
  });

  it('extracts streaming command previews from partial JSON deltas', () => {
    expect(extractStreamingCommandPreview('{"com')).toBeNull();
    expect(extractStreamingCommandPreview('{"command":"ss -tl')).toBe('ss -tl');
    expect(
      extractStreamingCommandPreview('```json\n{"command":"grep -E \\"22|443\\" /etc/ssh/sshd_config'),
    ).toBe('grep -E "22|443" /etc/ssh/sshd_config');
    expect(
      extractStreamingCommandPreview('{"command":"ls -la","explanation":"List files"}'),
    ).toBe('ls -la');
  });

  it('builds redacted terminal context and counts redacted credentials', () => {
    const sessionId = 'inline-ai-context-test';
    clearTerminalOutput(sessionId);
    appendTerminalOutput(
      sessionId,
      'DB_HOST=127.0.0.1\r\nAPI_TOKEN=sk-live-1234567890abcdef\r\nlistening on :22\r\n',
    );

    const snapshot = buildInlineTerminalContext(sessionId, 20);
    expect(snapshot.recentOutput).not.toContain('sk-live-1234567890abcdef');
    expect(snapshot.recentOutput).toMatch(/\[REDACTED(?: [A-Z0-9 _-]+)?\]/);
    expect(snapshot.redactedSecretCount).toBeGreaterThanOrEqual(1);

    clearTerminalOutput(sessionId);
  });
});
