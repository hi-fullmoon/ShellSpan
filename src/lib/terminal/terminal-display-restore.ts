import type { TerminalDisplayBinding, TerminalDisplayFrame, TerminalDisplaySnapshot } from '@/types/agent-session';

export const DEFAULT_MAX_PENDING_DISPLAY_FRAMES = 2048;
export const DEFAULT_MAX_PENDING_DISPLAY_BYTES = 16 * 1024 * 1024;

export interface RestoreTerminalDisplayOptions {
  maxPendingFrames?: number;
  maxPendingBytes?: number;
  onOverflow?: () => void;
}

/** Orders the snapshot boundary and the live frames from the same renderer. */
export function restoreTerminalDisplay(
  binding: TerminalDisplayBinding,
  write: (text: string) => void,
  requestSnapshot: () => void,
  options?: RestoreTerminalDisplayOptions,
) {
  let through: number | undefined;
  const pending = new Map<number, string>();
  let pendingBytes = 0;
  const maxPendingFrames = options?.maxPendingFrames ?? DEFAULT_MAX_PENDING_DISPLAY_FRAMES;
  const maxPendingBytes = options?.maxPendingBytes ?? DEFAULT_MAX_PENDING_DISPLAY_BYTES;

  const deletePending = (sequence: number): void => {
    const existing = pending.get(sequence);
    if (existing !== undefined) {
      pendingBytes -= existing.length;
      pending.delete(sequence);
    }
  };

  const clearPending = (): void => {
    pending.clear();
    pendingBytes = 0;
  };

  const flush = (): void => {
    if (through === undefined) return;
    let currentThrough = through;
    // Fast-path O(1) contiguous consumption starting at currentThrough + 1.
    while (true) {
      const nextSequence = currentThrough + 1;
      const text = pending.get(nextSequence);
      if (text === undefined) break;
      deletePending(nextSequence);
      write(text);
      currentThrough = nextSequence;
    }
    through = currentThrough;
    if (pending.size === 0) return;
    // Drop any obsolete frames <= currentThrough, then check if a gap remains.
    let hasGap = false;
    for (const sequence of [...pending.keys()]) {
      if (sequence <= currentThrough) {
        deletePending(sequence);
      } else {
        hasGap = true;
      }
    }
    if (hasGap) {
      through = undefined;
      requestSnapshot();
    }
  };

  return {
    receive(frame: TerminalDisplayFrame): void {
      if (frame.terminalSessionId !== binding.terminalSessionId || frame.terminalGeneration !== binding.terminalGeneration) return;
      if (through !== undefined && pending.size === 0) {
        if (frame.sequence <= through) return;
        if (frame.sequence === through + 1) {
          write(frame.text);
          through = frame.sequence;
          return;
        }
      }
      const priorText = pending.get(frame.sequence);
      const nextSize = priorText === undefined ? pending.size + 1 : pending.size;
      const nextBytes = pendingBytes - (priorText?.length ?? 0) + frame.text.length;
      if (nextSize > maxPendingFrames || nextBytes > maxPendingBytes) {
        clearPending();
        through = undefined;
        if (options?.onOverflow) {
          options.onOverflow();
        } else {
          requestSnapshot();
        }
        return;
      }
      pending.set(frame.sequence, frame.text);
      pendingBytes = nextBytes;
      flush();
    },
    apply(snapshot: TerminalDisplaySnapshot): void {
      write(snapshot.contents);
      through = snapshot.throughSequence;
      flush();
    },
    ready(): boolean {
      return through !== undefined;
    },
  };
}
