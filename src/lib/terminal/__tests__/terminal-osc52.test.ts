import { describe, expect, it } from 'vitest';
import { decodeTerminalClipboardWrite } from '../terminal-osc52';

describe('decodeTerminalClipboardWrite', () => {
  it('decodes valid UTF-8 base64 payloads', () => {
    const encoded = btoa(String.fromCharCode(...new TextEncoder().encode('hello 世界')));
    expect(decodeTerminalClipboardWrite(`c;${encoded}`, 'writeOnly')).toBe('hello 世界');
  });

  it('rejects non-canonical base64 padding and invalid UTF-8 byte sequences', () => {
    // Non-zero unused low bits before '=' padding (canonical is 'YQ==', 'YR==' has non-zero pad bits).
    expect(decodeTerminalClipboardWrite('c;YR==', 'writeOnly')).toBeNull();
    // Invalid UTF-8 lead byte 0xff -> /w==
    expect(decodeTerminalClipboardWrite('c;/w==', 'writeOnly')).toBeNull();
    // Query payload must be rejected.
    expect(decodeTerminalClipboardWrite('c;?', 'writeOnly')).toBeNull();
  });
});
