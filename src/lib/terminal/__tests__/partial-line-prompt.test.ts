import { describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { createPartialLinePromptWriter, type PartialLinePromptWriter } from '../partial-line-prompt';
import { createTerminalCommandBlocks, readTerminalCommandOutput } from '../terminal-command-blocks';

const write = (writer: PartialLinePromptWriter, data: string): Promise<void> =>
  new Promise((resolve) => writer.write(data, resolve));

const lineText = (terminal: Terminal, index: number): string =>
  terminal.buffer.active.getLine(index)?.translateToString(true) ?? '';

describe('partial-line prompt guard', () => {
  it('moves the prompt to column 0 of the next line when command output lacks a trailing newline', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    const writer = createPartialLinePromptWriter(terminal);
    try {
      await write(
        writer,
        '    " in a separate session. Chec\x1b]133;A\x07[root@VM-0-3-tencentos ~]# ',
      );
      expect(lineText(terminal, 0)).toBe('    " in a separate session. Chec');
      expect(lineText(terminal, 1)).toBe('[root@VM-0-3-tencentos ~]# ');
      expect(terminal.buffer.active.getLine(1)?.isWrapped).toBe(false);
      expect(terminal.buffer.active.cursorY).toBe(1);
      expect(terminal.buffer.active.cursorX).toBe('[root@VM-0-3-tencentos ~]# '.length);
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });

  it('does not insert an extra blank line when output already ends at column 0', async () => {
    const terminal = new Terminal({ cols: 60, rows: 10, allowProposedApi: true });
    const writer = createPartialLinePromptWriter(terminal);
    try {
      await write(writer, 'normal output\r\n\x1b]133;A\x07$ ');
      expect(lineText(terminal, 0)).toBe('normal output');
      expect(lineText(terminal, 1)).toBe('$ ');
      expect(terminal.buffer.active.cursorY).toBe(1);
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });

  it('advances by a single line when partial output fills the exact terminal width', async () => {
    const terminal = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    const writer = createPartialLinePromptWriter(terminal);
    try {
      const fullLine = 'x'.repeat(40);
      await write(writer, `${fullLine}\x1b]133;A\x07$ `);
      expect(lineText(terminal, 0)).toBe(fullLine);
      expect(lineText(terminal, 1)).toBe('$ ');
      expect(terminal.buffer.active.getLine(1)?.isWrapped).toBe(false);
      expect(terminal.buffer.active.cursorY).toBe(1);
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });

  it('scrolls cleanly when partial output is on the bottom row of the viewport', async () => {
    const terminal = new Terminal({ cols: 40, rows: 3, allowProposedApi: true });
    const writer = createPartialLinePromptWriter(terminal);
    try {
      await write(writer, 'row-1\r\nrow-2\r\npartial-row-3\x1b]133;A\x07$ ');
      const { baseY } = terminal.buffer.active;
      expect(baseY).toBe(1);
      expect(lineText(terminal, baseY + 1)).toBe('partial-row-3');
      expect(lineText(terminal, baseY + 2)).toBe('$ ');
      expect(terminal.buffer.active.cursorY).toBe(2);
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });

  it('does not alter cursor position in the alternate screen buffer', async () => {
    const terminal = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
    const writer = createPartialLinePromptWriter(terminal);
    try {
      await write(writer, '\x1b[?1049hALT\x1b]133;A\x07TAIL');
      expect(terminal.buffer.active.type).toBe('alternate');
      expect(lineText(terminal, 0)).toBe('ALTTAIL');
      expect(terminal.buffer.active.cursorY).toBe(0);
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });

  it('stays idempotent with command blocks and keeps exact captured output and prompt line markers', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    const writer = createPartialLinePromptWriter(terminal);
    const tracker = createTerminalCommandBlocks(terminal);
    try {
      await write(
        writer,
        '\x1b]133;A\x07$ head -c 1500 bridge.vim\r\n'
          + '\x1b]133;C;ShellSpan=1\x07    " in a separate session. Chec'
          + '\x1b]133;D;0;ShellSpan=1\x07'
          + '\x1b]133;A\x07[root@VM-0-3-tencentos ~]# echo next\r\n'
          + '\x1b]133;C;ShellSpan=2\x07next\r\n'
          + '\x1b]133;D;0;ShellSpan=2\x07'
          + '\x1b]133;A;cl=line\x07[root@VM-0-3-tencentos ~]# ',
      );
      expect(lineText(terminal, 0)).toBe('$ head -c 1500 bridge.vim');
      expect(lineText(terminal, 1)).toBe('    " in a separate session. Chec');
      expect(lineText(terminal, 2)).toBe('[root@VM-0-3-tencentos ~]# echo next');
      expect(lineText(terminal, 3)).toBe('next');
      expect(lineText(terminal, 4)).toBe('[root@VM-0-3-tencentos ~]# ');
      const [first, second] = tracker.list();
      expect(readTerminalCommandOutput(terminal, first)).toBe('    " in a separate session. Chec');
      expect(first.prompt?.line).toBe(0);
      expect(second.prompt?.line).toBe(2);
      expect(readTerminalCommandOutput(terminal, second)).toBe('next');
    } finally {
      tracker.dispose();
      writer.dispose();
      terminal.dispose();
    }
  });

  it('handles OSC 133;A split across write chunks', async () => {
    const terminal = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
    const writer = createPartialLinePromptWriter(terminal);
    try {
      await write(writer, 'partial\x1b]133;');
      await write(writer, 'A\x07$ ');
      expect(lineText(terminal, 0)).toBe('partial');
      expect(lineText(terminal, 1)).toBe('$ ');
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });

  it('preserves write order for back-to-back unawaited writes and ST-terminated OSC 133;A', async () => {
    const terminal = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
    const writer = createPartialLinePromptWriter(terminal);
    try {
      writer.write('partial');
      writer.write('\x1b]133;A\x1b\\');
      await write(writer, '$ next');
      expect(lineText(terminal, 0)).toBe('partial');
      expect(lineText(terminal, 1)).toBe('$ next');
      expect(terminal.buffer.active.getLine(1)?.isWrapped).toBe(false);
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });

  it('does not move cursor locally on Windows ConPTY terminals', async () => {
    const terminal = new Terminal({
      cols: 40,
      rows: 6,
      allowProposedApi: true,
      windowsPty: { backend: 'conpty', buildNumber: 26300 },
    });
    const writer = createPartialLinePromptWriter(terminal);
    try {
      await write(writer, 'partial\x1b]133;A\x07PS> ');
      expect(lineText(terminal, 0)).toBe('partialPS> ');
      expect(terminal.buffer.active.cursorY).toBe(0);
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });

  it('resolves queued barrier callbacks on dispose and after dispose without hanging', () => {
    let barrierCallback: (() => void) | undefined;
    const fakeTerminal = {
      options: {},
      buffer: { active: { type: 'normal', cursorX: 0 } },
      write: (_data: string, cb?: () => void) => {
        if (!barrierCallback) {
          barrierCallback = cb;
          return;
        }
        cb?.();
      },
    } as unknown as Terminal;

    const writer = createPartialLinePromptWriter(fakeTerminal);
    const queuedBarrier = vi.fn();
    const afterDispose = vi.fn();

    writer.write('partial\x1b]133;A\x07$ ');
    writer.write('', queuedBarrier);
    expect(queuedBarrier).not.toHaveBeenCalled();

    writer.dispose();
    expect(queuedBarrier).toHaveBeenCalledTimes(1);

    writer.write('', afterDispose);
    expect(afterDispose).toHaveBeenCalledTimes(1);
  });

  it('scans heavy ANSI SGR output followed by OSC 133;A accurately', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    const writer = createPartialLinePromptWriter(terminal);
    try {
      const colored = `${'\x1b[32mA\x1b[0m'.repeat(30)}\x1b]133;A\x07$ `;
      await write(writer, colored);
      expect(lineText(terminal, 0)).toBe('A'.repeat(30));
      expect(lineText(terminal, 1)).toBe('$ ');
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });

  it('never drops queued chunks or double-invokes callbacks after an OSC 133;A barrier', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    const writer = createPartialLinePromptWriter(terminal);
    const cb0 = vi.fn();
    const cb1 = vi.fn();
    const cb2 = vi.fn();
    const cb3 = vi.fn();
    try {
      // Exact chunking produced by PowerShell Invoke-NativePrompt on Windows:
      // OSC 133;A opens the barrier while OSC 1337, prompt text, and DSR arrive behind it.
      writer.write('\x1b]133;A\x07', cb0);
      writer.write('\x1b]1337;SetUserVar=ShellSpanNativeInput=MA==\x07', cb1);
      writer.write('PS C:\\Users\\zhengbiwen> ', cb2);
      await new Promise<void>((resolve) => {
        writer.write('', () => {
          cb3();
          resolve();
        });
      });
      expect(lineText(terminal, 0)).toBe('PS C:\\Users\\zhengbiwen> ');
      expect(terminal.buffer.active.cursorX).toBe('PS C:\\Users\\zhengbiwen> '.length);
      expect(terminal.buffer.active.cursorY).toBe(0);
      expect(cb0).toHaveBeenCalledTimes(1);
      expect(cb1).toHaveBeenCalledTimes(1);
      expect(cb2).toHaveBeenCalledTimes(1);
      expect(cb3).toHaveBeenCalledTimes(1);
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });

  it('preserves every prompt across rapid split ConPTY chunks without barrier stalls', async () => {
    const terminal = new Terminal({
      cols: 80,
      rows: 30,
      allowProposedApi: true,
      windowsPty: { backend: 'conpty', buildNumber: 26300 },
    });
    const writer = createPartialLinePromptWriter(terminal);
    const callbacks = Array.from({ length: 12 }, () => vi.fn());
    try {
      for (let i = 0; i < 4; i += 1) {
        if (i > 0) writer.write('\r\n');
        writer.write('\x1b]133;A\x07', callbacks[i * 3]);
        writer.write('\x1b]1337;SetUserVar=ShellSpanNativeInput=MA==\x07', callbacks[i * 3 + 1]);
        writer.write('PS C:\\Users\\zhengbiwen> ', callbacks[i * 3 + 2]);
      }
      await write(writer, '');
      for (let i = 0; i < 4; i += 1) {
        expect(lineText(terminal, i)).toBe('PS C:\\Users\\zhengbiwen> ');
      }
      expect(terminal.buffer.active.cursorX).toBe('PS C:\\Users\\zhengbiwen> '.length);
      expect(terminal.buffer.active.cursorY).toBe(3);
      for (const cb of callbacks) {
        expect(cb).toHaveBeenCalledTimes(1);
      }
    } finally {
      writer.dispose();
      terminal.dispose();
    }
  });
});
