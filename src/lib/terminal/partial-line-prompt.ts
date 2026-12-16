import type { Terminal } from '@xterm/xterm';

const OSC_PROMPT_START_PREFIX = '\x1b]133;A';
const MAX_PENDING_OSC_LENGTH = 256;

type PromptSegment =
  | { kind: 'data'; text: string }
  | { kind: 'promptStart'; text: string };

interface QueuedWrite {
  segments: PromptSegment[];
  segmentIndex: number;
  callback?: () => void;
}

export interface PartialLinePromptWriter {
  write: (chunk: string, callback?: () => void) => void;
  reset: () => void;
  dispose: () => void;
}

function shouldAdvancePromptLine(terminal: Terminal): boolean {
  // Windows ConPTY owns a backend virtual screen buffer with absolute cursor
  // coordinates (used by PSReadLine redraws and prompt-origin checks); advancing
  // locally in xterm would desynchronize cursorY from the console host.
  if (terminal.options.windowsPty?.backend === 'conpty') return false;
  const buffer = terminal.buffer.active;
  return buffer.type === 'normal' && buffer.cursorX > 0;
}

function scanPromptStartSegments(input: string): { segments: PromptSegment[]; pending: string } {
  const segments: PromptSegment[] = [];
  let dataStart = 0;
  let cursor = 0;

  const pushData = (end: number): void => {
    if (end > dataStart) {
      segments.push({ kind: 'data', text: input.slice(dataStart, end) });
    }
  };

  while (cursor < input.length) {
    const esc = input.indexOf('\x1b', cursor);
    if (esc === -1) break;

    const remainingLen = input.length - esc;
    if (remainingLen < OSC_PROMPT_START_PREFIX.length) {
      let prefixMatch = true;
      for (let i = 0; i < remainingLen; i += 1) {
        if (input.charCodeAt(esc + i) !== OSC_PROMPT_START_PREFIX.charCodeAt(i)) {
          prefixMatch = false;
          break;
        }
      }
      if (prefixMatch) {
        pushData(esc);
        return { segments, pending: input.slice(esc) };
      }
      cursor = esc + 1;
      continue;
    }

    if (!input.startsWith(OSC_PROMPT_START_PREFIX, esc)) {
      cursor = esc + 1;
      continue;
    }

    const afterPrefix = esc + OSC_PROMPT_START_PREFIX.length;
    if (afterPrefix === input.length) {
      pushData(esc);
      return { segments, pending: input.slice(esc) };
    }

    const nextChar = input[afterPrefix];
    if (nextChar === '\x07') {
      const end = afterPrefix + 1;
      pushData(esc);
      segments.push({ kind: 'promptStart', text: input.slice(esc, end) });
      dataStart = end;
      cursor = end;
      continue;
    }

    if (nextChar === '\x1b') {
      if (afterPrefix + 1 === input.length) {
        pushData(esc);
        return { segments, pending: input.slice(esc) };
      }
      if (input[afterPrefix + 1] === '\\') {
        const end = afterPrefix + 2;
        pushData(esc);
        segments.push({ kind: 'promptStart', text: input.slice(esc, end) });
        dataStart = end;
        cursor = end;
        continue;
      }
      cursor = esc + 1;
      continue;
    }

    if (nextChar === ';') {
      const limit = Math.min(input.length, esc + MAX_PENDING_OSC_LENGTH);
      let matchedEnd = -1;
      let aborted = false;

      for (let index = afterPrefix + 1; index < limit; index += 1) {
        const ch = input[index];
        if (ch === '\x07') {
          matchedEnd = index + 1;
          break;
        }
        if (ch === '\x1b') {
          if (index + 1 === input.length) {
            pushData(esc);
            return { segments, pending: input.slice(esc) };
          }
          if (input[index + 1] === '\\') {
            matchedEnd = index + 2;
            break;
          }
          aborted = true;
          break;
        }
        const code = input.charCodeAt(index);
        if (code < 0x20 || code === 0x7f) {
          aborted = true;
          break;
        }
      }

      if (matchedEnd !== -1) {
        pushData(esc);
        segments.push({ kind: 'promptStart', text: input.slice(esc, matchedEnd) });
        dataStart = matchedEnd;
        cursor = matchedEnd;
        continue;
      }

      if (!aborted && input.length - esc < MAX_PENDING_OSC_LENGTH) {
        pushData(esc);
        return { segments, pending: input.slice(esc) };
      }
    }

    cursor = esc + 1;
  }

  pushData(input.length);
  return { segments, pending: '' };
}

/**
 * Presentation-only OSC 133;A stream guard that prevents shell prompts from
 * colliding with partial-line command output (such as Bash after `head -c` or
 * `printf` without a trailing newline), using only public xterm.js APIs.
 *
 * When an OSC 133;A prompt boundary is encountered, preceding bytes are flushed
 * through xterm's write callback before checking `terminal.buffer.active`; if
 * the normal buffer cursor is past column 0, a standard CRLF is written ahead
 * of OSC 133;A so prompt markers and PS1 text land on column 0 of a fresh line.
 */
export function createPartialLinePromptWriter(terminal: Terminal): PartialLinePromptWriter {
  const queue: QueuedWrite[] = [];
  let queueHead = 0;
  let pending = '';
  let waitingForBarrier = false;
  let disposed = false;
  let generation = 0;

  const advanceQueueHead = (): void => {
    queueHead += 1;
    if (queueHead >= queue.length) {
      queue.length = 0;
      queueHead = 0;
    } else if (queueHead >= 64 && queueHead * 2 >= queue.length) {
      queue.splice(0, queueHead);
      queueHead = 0;
    }
  };

  const clearPendingQueue = (): void => {
    const dropped = queue.slice(queueHead);
    queue.length = 0;
    queueHead = 0;
    for (const item of dropped) {
      item.callback?.();
    }
  };

  const drain = (): void => {
    if (disposed || waitingForBarrier) return;

    outer: while (queueHead < queue.length) {
      const item = queue[queueHead];
      while (item.segmentIndex < item.segments.length) {
        const segment = item.segments[item.segmentIndex];
        if (segment.kind === 'data') {
          item.segmentIndex += 1;
          const next = item.segments[item.segmentIndex];
          const isLast = item.segmentIndex >= item.segments.length;

          if (next?.kind === 'promptStart') {
            if (terminal.options.windowsPty?.backend === 'conpty') {
              terminal.write(segment.text);
              continue;
            }
            waitingForBarrier = true;
            const currentGeneration = generation;
            terminal.write(segment.text, () => {
              if (disposed || currentGeneration !== generation) return;
              waitingForBarrier = false;
              if (shouldAdvancePromptLine(terminal)) {
                terminal.write('\r\n');
              }
              item.segmentIndex += 1;
              if (item.segmentIndex >= item.segments.length) {
                advanceQueueHead();
                terminal.write(next.text, item.callback);
              } else {
                terminal.write(next.text);
              }
              drain();
            });
            return;
          }

          if (isLast) {
            advanceQueueHead();
            terminal.write(segment.text, item.callback);
            continue outer;
          }
          terminal.write(segment.text);
          continue;
        }

        if (terminal.options.windowsPty?.backend === 'conpty') {
          item.segmentIndex += 1;
          if (item.segmentIndex >= item.segments.length) {
            advanceQueueHead();
            terminal.write(segment.text, item.callback);
            continue outer;
          }
          terminal.write(segment.text);
          continue;
        }

        waitingForBarrier = true;
        const currentGeneration = generation;
        terminal.write('', () => {
          if (disposed || currentGeneration !== generation) return;
          waitingForBarrier = false;
          if (shouldAdvancePromptLine(terminal)) {
            terminal.write('\r\n');
          }
          item.segmentIndex += 1;
          if (item.segmentIndex >= item.segments.length) {
            advanceQueueHead();
            terminal.write(segment.text, item.callback);
          } else {
            terminal.write(segment.text);
          }
          drain();
        });
        return;
      }

      advanceQueueHead();
      item.callback?.();
    }
  };

  return {
    write(chunk: string, callback?: () => void): void {
      if (disposed) {
        callback?.();
        return;
      }

      if (chunk.length === 0) {
        if (!waitingForBarrier && queueHead >= queue.length) {
          terminal.write('', callback);
        } else {
          queue.push({ segments: [{ kind: 'data', text: '' }], segmentIndex: 0, callback });
        }
        return;
      }

      if (
        !pending
        && !waitingForBarrier
        && queueHead >= queue.length
        && (terminal.options.windowsPty?.backend === 'conpty' || !chunk.includes('\x1b'))
      ) {
        terminal.write(chunk, callback);
        return;
      }

      const scanned = scanPromptStartSegments(pending + chunk);
      pending = scanned.pending;
      const segments = scanned.segments.length > 0
        ? scanned.segments
        : [{ kind: 'data' as const, text: '' }];
      queue.push({ segments, segmentIndex: 0, callback });
      drain();
    },

    reset(): void {
      generation += 1;
      pending = '';
      waitingForBarrier = false;
      clearPendingQueue();
    },

    dispose(): void {
      disposed = true;
      generation += 1;
      pending = '';
      waitingForBarrier = false;
      clearPendingQueue();
    },
  };
}
