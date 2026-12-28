export type PredictiveEchoMode = 'off' | 'auto' | 'always';

export interface PredictiveEchoContext {
  mode: PredictiveEchoMode;
  isRemoteSsh: boolean;
  isAlternateScreen: boolean;
  isNativeInputOwned: boolean;
  isReadOnly?: boolean;
}

interface PendingPrediction {
  char: string;
  sentAt: number;
}

const AUTO_ENABLE_RTT_MS = 60;
const AUTO_DISABLE_RTT_MS = 30;
const RTT_EWMA_ALPHA = 0.35;
const MAX_PENDING_PREDICTIONS = 64;
const UNCONFIRMED_SUPPRESS_MS = 1_500;
const MAX_PROMPT_TAIL_CHARS = 128;

// Dim + underline for predicted characters; reset dim + underline right after.
const PREDICT_STYLE_START = '\x1b[2;4m';
const PREDICT_STYLE_END = '\x1b[22;24m';

// Matches common password / passphrase / OTP prompts at the end of a line.
const SENSITIVE_PROMPT_PATTERN =
  /(?:password|passphrase|passcode|pin|otp|verification code|enter secret|token|sudo.*for\s+\S+)[^:\n]{0,40}:\s*$/i;

// Strips CSI/OSC escape sequences for safe prompt-tail inspection.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_PATTERN = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

function isPrintableAsciiChar(data: string): boolean {
  if (data.length !== 1) return false;
  const code = data.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e;
}

function isBackspaceKey(data: string): boolean {
  return data === '\x7f' || data === '\x08';
}

function containsTerminalControl(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export class PredictiveLocalEchoEngine {
  private pending: PendingPrediction[] = [];
  private smoothedRttMs: number | null = null;
  private autoActive = false;
  private suppressedUntilNewline = false;
  private promptTail = '';
  private lastSimpleSend: { char: string; sentAt: number } | null = null;

  public get pendingCount(): number {
    return this.pending.length;
  }

  public get rttMs(): number | null {
    return this.smoothedRttMs;
  }

  public get isActiveInAutoMode(): boolean {
    return this.autoActive;
  }

  public reset(): void {
    this.pending = [];
    this.suppressedUntilNewline = false;
    this.promptTail = '';
    this.lastSimpleSend = null;
  }

  private canPredict(context: PredictiveEchoContext): boolean {
    if (!context.isRemoteSsh) return false;
    if (context.mode === 'off') return false;
    if (context.isAlternateScreen || context.isNativeInputOwned || context.isReadOnly) {
      return false;
    }
    if (this.suppressedUntilNewline) return false;
    if (SENSITIVE_PROMPT_PATTERN.test(this.promptTail)) return false;
    if (context.mode === 'always') return true;
    return this.autoActive;
  }

  private recordRttSample(rttMs: number): void {
    const clamped = Math.max(0, Math.min(rttMs, 10_000));
    this.smoothedRttMs = this.smoothedRttMs === null
      ? clamped
      : (this.smoothedRttMs * (1 - RTT_EWMA_ALPHA)) + (clamped * RTT_EWMA_ALPHA);

    if (!this.autoActive && this.smoothedRttMs >= AUTO_ENABLE_RTT_MS) {
      this.autoActive = true;
    } else if (this.autoActive && this.smoothedRttMs <= AUTO_DISABLE_RTT_MS) {
      this.autoActive = false;
    }
  }

  /**
   * Called right before user input is sent over SSH.
   * Returns an optional local ANSI string to write immediately to xterm.
   */
  public onUserInput(
    data: string,
    context: PredictiveEchoContext,
    now = Date.now(),
  ): string | null {
    if (!context.isRemoteSsh) return null;

    // Even before auto mode activates, track single-keystroke RTT probes.
    if (isPrintableAsciiChar(data)) {
      this.lastSimpleSend = { char: data, sentAt: now };
    } else {
      this.lastSimpleSend = null;
    }

    // If an older prediction was never echoed back within threshold, assume remote ECHO=0.
    if (
      this.pending.length > 0
      && now - this.pending[0].sentAt >= UNCONFIRMED_SUPPRESS_MS
    ) {
      const erase = '\b \b'.repeat(this.pending.length);
      this.pending = [];
      this.suppressedUntilNewline = true;
      return erase;
    }

    if (data === '\r' || data === '\n') {
      const erase = this.pending.length > 0 ? '\b \b'.repeat(this.pending.length) : null;
      this.pending = [];
      this.suppressedUntilNewline = false;
      return erase;
    }

    if (!this.canPredict(context)) {
      if (this.pending.length > 0) {
        const erase = '\b \b'.repeat(this.pending.length);
        this.pending = [];
        return erase;
      }
      return null;
    }

    if (isBackspaceKey(data)) {
      if (this.pending.length === 0) return null;
      this.pending.pop();
      return '\b \b';
    }

    if (!isPrintableAsciiChar(data)) {
      if (this.pending.length > 0) {
        const erase = '\b \b'.repeat(this.pending.length);
        this.pending = [];
        return erase;
      }
      return null;
    }

    if (this.pending.length >= MAX_PENDING_PREDICTIONS) {
      return null;
    }

    this.pending.push({ char: data, sentAt: now });
    return `${PREDICT_STYLE_START}${data}${PREDICT_STYLE_END}`;
  }

  /**
   * Called when authoritative output arrives from the remote SSH stream.
   * Reconciles any locally predicted cells cleanly with the remote bytes.
   */
  public onRemoteOutput(
    chunk: string,
    context: PredictiveEchoContext,
    now = Date.now(),
  ): string {
    if (!chunk) return chunk;

    this.updatePromptTail(chunk);

    // Calibrate RTT from unpredicted single-character echo so auto mode can activate.
    if (this.lastSimpleSend && chunk === this.lastSimpleSend.char) {
      this.recordRttSample(now - this.lastSimpleSend.sentAt);
      this.lastSimpleSend = null;
    } else if (this.lastSimpleSend && chunk.length > 1) {
      this.lastSimpleSend = null;
    }

    if (this.pending.length === 0) {
      return chunk;
    }

    const erasePrefix = '\b \b'.repeat(this.pending.length);

    if (
      context.isAlternateScreen
      || context.isNativeInputOwned
      || containsTerminalControl(chunk)
    ) {
      this.pending = [];
      return `${erasePrefix}${chunk}`;
    }

    // Reconcile matching echoed prefix against queued predictions.
    let matched = 0;
    while (
      matched < chunk.length
      && matched < this.pending.length
      && chunk[matched] === this.pending[matched].char
    ) {
      this.recordRttSample(now - this.pending[matched].sentAt);
      matched += 1;
    }

    if (matched === chunk.length) {
      this.pending.splice(0, matched);
      const remaining = this.pending.map((item) => item.char).join('');
      if (!remaining) {
        return `${erasePrefix}${chunk}`;
      }
      return `${erasePrefix}${chunk}${PREDICT_STYLE_START}${remaining}${PREDICT_STYLE_END}`;
    }

    // Remote output diverged from prediction: discard predictions and trust remote output.
    this.pending = [];
    return `${erasePrefix}${chunk}`;
  }

  /**
   * Flushes and erases any timed-out predictions (e.g. remote ECHO=0 silent prompt).
   */
  public flushStalePredictions(now = Date.now()): string | null {
    if (this.pending.length === 0) return null;
    if (now - this.pending[0].sentAt < UNCONFIRMED_SUPPRESS_MS) return null;
    const erase = '\b \b'.repeat(this.pending.length);
    this.pending = [];
    this.suppressedUntilNewline = true;
    return erase;
  }

  private updatePromptTail(chunk: string): void {
    const plain = chunk.replace(ANSI_ESCAPE_PATTERN, '');
    if (!plain) return;
    if (plain.includes('\n') || plain.includes('\r')) {
      this.suppressedUntilNewline = false;
    }
    const lastBreak = Math.max(plain.lastIndexOf('\n'), plain.lastIndexOf('\r'));
    const next = lastBreak >= 0
      ? plain.slice(lastBreak + 1)
      : `${this.promptTail}${plain}`;
    this.promptTail = next.length > MAX_PROMPT_TAIL_CHARS
      ? next.slice(-MAX_PROMPT_TAIL_CHARS)
      : next;
  }
}
