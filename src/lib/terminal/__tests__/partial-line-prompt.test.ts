import { describe, expect, it } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { installPartialLinePromptGuard } from '../partial-line-prompt';
import { createTerminalCommandBlocks, readTerminalCommandOutput } from '../terminal-command-blocks';

const write = (terminal: Terminal, data: string): Promise<void> =>
  new Promise((resolve) => terminal.write(data, resolve));

const lineText = (terminal: Terminal, index: number): string =>
  terminal.buffer.active.getLine(index)?.translateToString(true) ?? '';

describe('partial-line prompt guard', () => {
  it('moves the prompt to column 0 of the next line when command output lacks a trailing newline', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    const guard = installPartialLinePromptGuard(terminal);
    try {
      await write(
        terminal,
        '    " in a separate session. Chec\x1b]133;A\x07[root@VM-0-3-tencentos ~]# ',
      );
      expect(lineText(terminal, 0)).toBe('    " in a separate session. Chec');
      expect(lineText(terminal, 1)).toBe('[root@VM-0-3-tencentos ~]# ');
      expect(terminal.buffer.active.getLine(1)?.isWrapped).toBe(false);
      expect(terminal.buffer.active.cursorY).toBe(1);
      expect(terminal.buffer.active.cursorX).toBe('[root@VM-0-3-tencentos ~]# '.length);
    } finally {
      guard.dispose();
      terminal.dispose();
    }
  });

  it('does not insert an extra blank line when output already ends at column 0', async () => {
    const terminal = new Terminal({ cols: 60, rows: 10, allowProposedApi: true });
    const guard = installPartialLinePromptGuard(terminal);
    try {
      await write(terminal, 'normal output\r\n\x1b]133;A\x07$ ');
      expect(lineText(terminal, 0)).toBe('normal output');
      expect(lineText(terminal, 1)).toBe('$ ');
      expect(terminal.buffer.active.cursorY).toBe(1);
    } finally {
      guard.dispose();
      terminal.dispose();
    }
  });

  it('advances by a single line when partial output fills the exact terminal width', async () => {
    const terminal = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    const guard = installPartialLinePromptGuard(terminal);
    try {
      const fullLine = 'x'.repeat(40);
      await write(terminal, `${fullLine}\x1b]133;A\x07$ `);
      expect(lineText(terminal, 0)).toBe(fullLine);
      expect(lineText(terminal, 1)).toBe('$ ');
      expect(terminal.buffer.active.getLine(1)?.isWrapped).toBe(false);
      expect(terminal.buffer.active.cursorY).toBe(1);
    } finally {
      guard.dispose();
      terminal.dispose();
    }
  });

  it('scrolls cleanly when partial output is on the bottom row of the viewport', async () => {
    const terminal = new Terminal({ cols: 40, rows: 3, allowProposedApi: true });
    const guard = installPartialLinePromptGuard(terminal);
    try {
      await write(terminal, 'row-1\r\nrow-2\r\npartial-row-3\x1b]133;A\x07$ ');
      const { baseY } = terminal.buffer.active;
      expect(baseY).toBe(1);
      expect(lineText(terminal, baseY + 1)).toBe('partial-row-3');
      expect(lineText(terminal, baseY + 2)).toBe('$ ');
      expect(terminal.buffer.active.cursorY).toBe(2);
    } finally {
      guard.dispose();
      terminal.dispose();
    }
  });

  it('does not alter cursor position in the alternate screen buffer', async () => {
    const terminal = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
    const guard = installPartialLinePromptGuard(terminal);
    try {
      await write(terminal, '\x1b[?1049hALT\x1b]133;A\x07TAIL');
      expect(terminal.buffer.active.type).toBe('alternate');
      expect(lineText(terminal, 0)).toBe('ALTTAIL');
      expect(terminal.buffer.active.cursorY).toBe(0);
    } finally {
      guard.dispose();
      terminal.dispose();
    }
  });

  it('stays idempotent with command blocks and keeps exact captured output and prompt line markers', async () => {
    const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    const guard = installPartialLinePromptGuard(terminal);
    const tracker = createTerminalCommandBlocks(terminal);
    try {
      await write(
        terminal,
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
      guard.dispose();
      terminal.dispose();
    }
  });

  it('handles OSC 133;A split across write chunks', async () => {
    const terminal = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
    const guard = installPartialLinePromptGuard(terminal);
    try {
      await write(terminal, 'partial\x1b]133;');
      await write(terminal, 'A\x07$ ');
      expect(lineText(terminal, 0)).toBe('partial');
      expect(lineText(terminal, 1)).toBe('$ ');
    } finally {
      guard.dispose();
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
    const guard = installPartialLinePromptGuard(terminal);
    try {
      await write(terminal, 'partial\x1b]133;A\x07PS> ');
      expect(lineText(terminal, 0)).toBe('partialPS> ');
      expect(terminal.buffer.active.cursorY).toBe(0);
    } finally {
      guard.dispose();
      terminal.dispose();
    }
  });
});
