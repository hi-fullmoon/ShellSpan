import type { Terminal } from '@xterm/xterm';

const OSC_PROMPT_START_PREFIX = '\x1b]133;A';
const MAX_PENDING_OSC_LENGTH = 256;

type PromptSegment =
  | { kind: 'data'; text: string }
  | { kind: 'promptStart'; text: string };

interface QueuedWrite {
  segments: PromptSegment[];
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

    const remaining = input.slice(esc);
    if (remaining.length < OSC_PROMPT_START_PREFIX.length) {
      if (OSC_PROMPT_START_PREFIX.startsWith(remaining)) {
        pushData(esc);
        return { segments, pending: remaining };
      }
      cursor = esc + 1;
      continue;
    }

    if (!remaining.startsWith(OSC_PROMPT_START_PREFIX)) {
      cursor = esc + 1;
      continue;
    }

    const afterPrefix = esc + OSC_PROMPT_START_PREFIX.length;
    if (afterPrefix === input.length) {
      pushData(esc);
      return { segments, pending: remaining };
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
        return { segments, pending: remaining };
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
            return { segments, pending: remaining };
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
        return { segments, pending: remaining };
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
  let pending = '';
  let waitingForBarrier = false;
  let disposed = false;
  let generation = 0;

  const drain = (): void => {
    if (disposed || waitingForBarrier) return;

    while (queue.length > 0) {
      const item = queue[0];
      while (item.segments.length > 0) {
        const segment = item.segments[0];
        if (segment.kind === 'data') {
          item.segments.shift();
          const next = item.segments[0];
          const isLast = item.segments.length === 0;

          if (next?.kind === 'promptStart') {
            waitingForBarrier = true;
            const currentGeneration = generation;
            terminal.write(segment.text, () => {
              if (disposed || currentGeneration !== generation) return;
              waitingForBarrier = false;
              if (shouldAdvancePromptLine(terminal)) {
                terminal.write('\r\n');
              }
              item.segments.shift();
              if (item.segments.length === 0) {
                queue.shift();
                terminal.write(next.text, item.callback);
              } else {
                terminal.write(next.text);
              }
              drain();
            });
            return;
          }

          if (isLast) {
            queue.shift();
            terminal.write(segment.text, item.callback);
          } else {
            terminal.write(segment.text);
          }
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
          item.segments.shift();
          if (item.segments.length === 0) {
            queue.shift();
            terminal.write(segment.text, item.callback);
          } else {
            terminal.write(segment.text);
          }
          drain();
        });
        return;
      }

      queue.shift();
      item.callback?.();
    }
  };

  return {
    write(chunk: string, callback?: () => void): void {
      if (disposed) return;

      if (chunk.length === 0) {
        if (!waitingForBarrier && queue.length === 0) {
          terminal.write('', callback);
        } else {
          queue.push({ segments: [{ kind: 'data', text: '' }], callback });
        }
        return;
      }

      if (!pending && !waitingForBarrier && queue.length === 0 && !chunk.includes('\x1b')) {
        terminal.write(chunk, callback);
        return;
      }

      const scanned = scanPromptStartSegments(pending + chunk);
      pending = scanned.pending;
      const segments = scanned.segments.length > 0
        ? scanned.segments
        : [{ kind: 'data' as const, text: '' }];
      queue.push({ segments, callback });
      drain();
    },

    reset(): void {
      generation += 1;
      pending = '';
      waitingForBarrier = false;
      const dropped = queue.splice(0);
      for (const item of dropped) {
        item.callback?.();
      }
    },

    dispose(): void {
      disposed = true;
      generation += 1;
      pending = '';
      waitingForBarrier = false;
      queue.length = 0;
    },
  };
}
