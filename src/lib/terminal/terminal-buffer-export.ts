import type { Terminal } from '@xterm/xterm';
import { SerializeAddon } from '@xterm/addon-serialize';
import {
  invokeExportTerminalBuffer,
  invokeRevealPath,
  invokeStartTerminalRecording,
  invokeStopTerminalRecording,
  type TerminalExportFormat,
  type TerminalRecordingFormat,
} from '@/lib/ipc/tauri';
import type { LocaleKey } from '@/locales';
import { useTerminalStore } from '@/stores/terminalStore';
import { useToastStore } from '@/stores/toastStore';

type TranslateFn = (key: LocaleKey, variables?: Record<string, string | number>) => string;

const busyRecordingSessions = new Set<string>();
const busyListeners = new Set<() => void>();

function notifyBusyListeners(): void {
  busyListeners.forEach((listener) => listener());
}

export function subscribeTerminalRecordingBusy(listener: () => void): () => void {
  busyListeners.add(listener);
  return () => { busyListeners.delete(listener); };
}

export function isTerminalRecordingBusy(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId && busyRecordingSessions.has(sessionId));
}

export function terminalBufferText(terminal: Terminal, first = 0, last = terminal.buffer.active.length - 1): string {
  const buffer = terminal.buffer.active;
  const chunks: string[] = [];
  for (let index = Math.max(0, first); index <= last && index < buffer.length; index++) {
    const line = buffer.getLine(index);
    if (!line) break;
    const continuation = index < last && buffer.getLine(index + 1)?.isWrapped;
    chunks.push(line.translateToString(!continuation));
    if (!continuation && index < last) chunks.push('\n');
  }
  return chunks.join('').trimEnd();
}

export async function serializeTerminalBuffer(terminal: Terminal, format: TerminalExportFormat): Promise<string> {
  await new Promise<void>((resolve) => terminal.write('', resolve));
  if (format === 'text') return terminalBufferText(terminal);
  const addon = new SerializeAddon();
  terminal.loadAddon(addon);
  try {
    return addon.serialize({ excludeModes: true });
  } finally {
    addon.dispose();
  }
}

export async function exportTerminalOutput(
  terminal: Terminal,
  format: TerminalExportFormat,
  t: TranslateFn,
): Promise<void> {
  try {
    const content = await serializeTerminalBuffer(terminal, format);
    const path = await invokeExportTerminalBuffer(format, content);
    if (!path) return;
    useToastStore.getState().addToast(
      t('terminal.recording.exported'),
      'success',
      undefined,
      {
        label: t('terminal.recording.reveal'),
        onClick: () => {
          void invokeRevealPath(path).catch(() => {
            useToastStore.getState().addToast(t('ai.path.revealFailed'), 'error');
          });
        },
      },
    );
  } catch {
    useToastStore.getState().addToast(t('terminal.recording.exportFailed'), 'error');
  }
}

export async function changeTerminalRecording(
  sessionId: string,
  terminal: Terminal | null | undefined,
  format: TerminalRecordingFormat | undefined,
  t: TranslateFn,
): Promise<void> {
  if (busyRecordingSessions.has(sessionId)) return;
  if (format && !terminal) return;
  busyRecordingSessions.add(sessionId);
  notifyBusyListeners();
  try {
    const status = format && terminal
      ? await invokeStartTerminalRecording(sessionId, format, terminal.cols, terminal.rows)
      : await invokeStopTerminalRecording(sessionId);
    if (format && !status) return;
    useTerminalStore.getState().setRecording(sessionId, status?.active ? status : undefined);
    if (!format && status) {
      useToastStore.getState().addToast(
        status.droppedFrames > 0
          ? t('terminal.recording.stopped', { dropped: status.droppedFrames })
          : t('terminal.recording.stoppedClean'),
        'success',
        undefined,
        {
          label: t('terminal.recording.reveal'),
          onClick: () => {
            void invokeRevealPath(status.path).catch(() => {
              useToastStore.getState().addToast(t('ai.path.revealFailed'), 'error');
            });
          },
        },
      );
    }
  } catch {
    if (!format) useTerminalStore.getState().setRecording(sessionId);
    useToastStore.getState().addToast(t('terminal.recording.failed'), 'error');
  } finally {
    busyRecordingSessions.delete(sessionId);
    notifyBusyListeners();
  }
}
