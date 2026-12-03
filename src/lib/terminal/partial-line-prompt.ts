import type { IDisposable, Terminal } from '@xterm/xterm';

interface XtermInputHandlerAccess {
  _core?: {
    _inputHandler?: {
      carriageReturn?: () => unknown;
      lineFeed?: () => unknown;
    };
  };
}

/**
 * When a shell emits OSC 133;A (prompt start) immediately after output that
 * lacked a trailing newline, advance the normal buffer to column 0 of the next
 * line before prompt markers and PS1 text are rendered.
 *
 * Idempotent: once the cursor is at column 0, subsequent calls for the same
 * prompt boundary are no-ops regardless of OSC handler registration order.
 */
export function ensurePromptStartsOnFreshLine(terminal: Terminal): boolean {
  // Windows ConPTY owns a backend virtual screen buffer with absolute cursor
  // coordinates (used by PSReadLine redraws and prompt-origin checks); advancing
  // locally in xterm would desynchronize cursorY from the console host.
  if (terminal.options.windowsPty?.backend === 'conpty') return false;
  const buffer = terminal.buffer.active;
  if (buffer.type !== 'normal' || buffer.cursorX <= 0) return false;
  const inputHandler = (terminal as unknown as XtermInputHandlerAccess)._core?._inputHandler;
  if (
    typeof inputHandler?.carriageReturn !== 'function'
    || typeof inputHandler?.lineFeed !== 'function'
  ) {
    return false;
  }
  inputHandler.carriageReturn();
  inputHandler.lineFeed();
  return true;
}

/**
 * Presentation-only OSC 133;A guard that prevents shell prompts from colliding
 * with partial-line command output (such as Bash after `head -c` or `printf`
 * without a trailing newline). Never mutates raw PTY capture or alternate
 * screen buffers.
 */
export function installPartialLinePromptGuard(terminal: Terminal): IDisposable {
  return terminal.parser.registerOscHandler(133, (payload) => {
    if (payload === 'A' || payload.startsWith('A;')) {
      ensurePromptStartsOnFreshLine(terminal);
    }
    return false;
  });
}
