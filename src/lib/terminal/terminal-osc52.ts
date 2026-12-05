import type { TerminalOsc52Policy } from '@/types';

export const OSC52_MAX_BYTES = 1024 * 1024;
const MAX_ENCODED_LENGTH = Math.ceil(OSC52_MAX_BYTES / 3) * 4;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const decoder = new TextDecoder('utf-8', { fatal: true });

function hasCanonicalBase64Padding(encoded: string): boolean {
  const len = encoded.length;
  if (len === 0) return true;
  if (encoded.charCodeAt(len - 1) !== 0x3d) return true; // not '='
  if (encoded.charCodeAt(len - 2) === 0x3d) {
    // Two '=' pad chars: lower 4 bits of the preceding sextet must be zero.
    const sextet = BASE64_ALPHABET.indexOf(encoded[len - 3]);
    return sextet >= 0 && (sextet & 0x0f) === 0;
  }
  // One '=' pad char: lower 2 bits of the preceding sextet must be zero.
  const sextet = BASE64_ALPHABET.indexOf(encoded[len - 2]);
  return sextet >= 0 && (sextet & 0x03) === 0;
}

export function decodeTerminalClipboardWrite(payload: string, policy: TerminalOsc52Policy): string | null {
  if (policy === 'disabled' || payload.length > MAX_ENCODED_LENGTH + 3) return null;
  const separator = payload.indexOf(';');
  if (separator < 0 || !/^[cp]{0,2}$/.test(payload.slice(0, separator))) return null;
  const encoded = payload.slice(separator + 1);
  if (encoded.length > MAX_ENCODED_LENGTH || encoded.length % 4 !== 0
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
    || !hasCanonicalBase64Padding(encoded)) return null;
  try {
    const raw = atob(encoded);
    if (raw.length > OSC52_MAX_BYTES) return null;
    const bytes = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index += 1) {
      bytes[index] = raw.charCodeAt(index);
    }
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}
