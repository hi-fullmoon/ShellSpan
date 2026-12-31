import { sanitizeSingleLineTerminalCommand } from '@/lib/ai/terminal-insert';
import { isSafeReadOnlyCommand } from '@/lib/terminal/safe-shell-command';
import { getRecentTerminalOutput } from '@/lib/terminal/terminal-output-buffer';

export type InlineCommandSafety = 'readOnly' | 'normal' | 'caution' | 'invalid';

export interface InlineCommandWordDiffPart {
  readonly type: 'same' | 'add' | 'del';
  readonly text: string;
}

export interface InlineTerminalContextSnapshot {
  readonly recentOutput: string;
  readonly redactedSecretCount: number;
}

const REDACTION_MARKER_PATTERN = /\[REDACTED(?: [A-Z0-9 _-]+)?\]/g;
const COMMAND_FIELD_PATTERN = /"command"\s*:\s*"/;
const CAUTION_COMMAND_PATTERN =
  /(?:^|[;&|]\s*)(?:sudo\s+)?(?:rm|mv|cp|truncate|dd|mkfs|chmod|chown|kill|pkill|killall|reboot|shutdown|poweroff|halt|firewall-cmd|iptables|ip6tables|ufw|nft|useradd|userdel|usermod|passwd|crontab|tee|systemctl\s+(?:start|stop|restart|reload|enable|disable|mask)|service\s+\S+\s+(?:start|stop|restart|reload))\b|\bsed\s+[^\n]*-i\b|(?:\s>>?\s)|(?:\$\()|`/i;

export function classifyInlineCommandSafety(command: string): InlineCommandSafety {
  const sanitized = sanitizeSingleLineTerminalCommand(command);
  if (!sanitized) return 'invalid';
  if (isSafeReadOnlyCommand(sanitized)) return 'readOnly';
  return CAUTION_COMMAND_PATTERN.test(sanitized) ? 'caution' : 'normal';
}

export function computeCommandWordDiff(
  previous: string,
  next: string,
): InlineCommandWordDiffPart[] {
  if (!previous && !next) return [];
  if (previous === next) return [{ type: 'same', text: next }];

  const a = previous.split(/(\s+)/).filter(Boolean);
  const b = next.split(/(\s+)/).filter(Boolean);
  const n = a.length;
  const m = b.length;

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const raw: InlineCommandWordDiffPart[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      raw.push({ type: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      raw.push({ type: 'del', text: a[i] });
      i += 1;
    } else {
      raw.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    raw.push({ type: 'del', text: a[i] });
    i += 1;
  }
  while (j < m) {
    raw.push({ type: 'add', text: b[j] });
    j += 1;
  }

  const merged: InlineCommandWordDiffPart[] = [];
  for (const part of raw) {
    const last = merged[merged.length - 1];
    if (last && last.type === part.type) {
      merged[merged.length - 1] = { type: last.type, text: last.text + part.text };
    } else {
      merged.push(part);
    }
  }
  return merged;
}

/**
 * Extracts a best-effort live preview of the JSON `"command"` string while the
 * model is still streaming response deltas.
 */
export function extractStreamingCommandPreview(rawStreamText: string): string | null {
  const match = COMMAND_FIELD_PATTERN.exec(rawStreamText);
  if (!match) return null;

  let index = match.index + match[0].length;
  let output = '';
  while (index < rawStreamText.length) {
    const ch = rawStreamText[index];
    if (ch === '"') break;
    if (ch === '\\') {
      const next = rawStreamText[index + 1];
      if (next === undefined) break;
      if (next === '"' || next === '\\' || next === '/') {
        output += next;
        index += 2;
      } else if (next === 't') {
        output += '\t';
        index += 2;
      } else if (next === 'n' || next === 'r') {
        // Single-line preview only; stop before injected line breaks.
        break;
      } else if (next === 'u') {
        const hex = rawStreamText.slice(index + 2, index + 6);
        if (hex.length < 4) break;
        const code = Number.parseInt(hex, 16);
        if (Number.isNaN(code) || code < 0x20 || code === 0x7f) break;
        output += String.fromCharCode(code);
        index += 6;
      } else {
        output += next;
        index += 2;
      }
      continue;
    }
    if (ch === '\n' || ch === '\r') break;
    output += ch;
    index += 1;
  }

  return output.length > 0 ? output : null;
}

export function buildInlineTerminalContext(
  sessionId: string,
  maxLines = 20,
): InlineTerminalContextSnapshot {
  const recentOutput = getRecentTerminalOutput(sessionId, maxLines);
  if (!recentOutput) {
    return { recentOutput: '', redactedSecretCount: 0 };
  }
  const matches = recentOutput.match(REDACTION_MARKER_PATTERN);
  return {
    recentOutput,
    redactedSecretCount: matches ? matches.length : 0,
  };
}
