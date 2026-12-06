import { redactTerminalSecrets } from '@/lib/terminal/terminal-output-buffer';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(message: string, ...details: unknown[]): void;
  info(message: string, ...details: unknown[]): void;
  warn(message: string, ...details: unknown[]): void;
  error(message: string, ...details: unknown[]): void;
}

// Kept in sync with isTauriRuntime() in '@/lib/ipc/tauri'. Duplicated on purpose:
// the logger must stay dependency-free because '@/lib/ipc/tauri' is frequently
// vi.mock'ed in tests, and tauri.ts itself imports this module.
function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function serializeDetail(detail: unknown): string {
  if (detail instanceof Error) {
    return redactTerminalSecrets(detail.stack ?? detail.message);
  }
  if (typeof detail === 'string') {
    return redactTerminalSecrets(detail);
  }
  try {
    return redactTerminalSecrets(JSON.stringify(detail) ?? String(detail));
  } catch {
    return redactTerminalSecrets(String(detail));
  }
}

function formatPayload(message: string, details: unknown[]): string {
  if (details.length === 0) {
    return message;
  }
  return `${message} ${details.map(serializeDetail).join(' ')}`;
}

function formatRecord(module: string, message: string, details: unknown[]): string {
  return `[${module}] ${formatPayload(message, details)}`;
}

let tauriLogPluginPromise: Promise<typeof import('@tauri-apps/plugin-log')> | null = null;

function loadTauriLogPlugin(): Promise<typeof import('@tauri-apps/plugin-log')> {
  if (!tauriLogPluginPromise) {
    tauriLogPluginPromise = import('@tauri-apps/plugin-log').catch((error: unknown) => {
      tauriLogPluginPromise = null;
      throw error;
    });
  }
  return tauriLogPluginPromise;
}

async function writeToTauriLog(level: LogLevel, module: string, payload: string): Promise<void> {
  try {
    const plugin = await loadTauriLogPlugin();
    await plugin[level](payload, { file: module });
  } catch {
    // Logging must never throw.
  }
}

export function createLogger(module: string): Logger {
  const write = (level: LogLevel, message: string, details: unknown[]): void => {
    try {
      if (isTauriRuntime()) {
        void writeToTauriLog(level, module, formatPayload(message, details));
        return;
      }
      console[level](formatRecord(module, message, details));
    } catch {
      // Logging must never throw.
    }
  };

  return {
    debug: (message, ...details) => write('debug', message, details),
    info: (message, ...details) => write('info', message, details),
    warn: (message, ...details) => write('warn', message, details),
    error: (message, ...details) => write('error', message, details),
  };
}

export function initGlobalErrorLogging(): void {
  if (typeof window === 'undefined') {
    return;
  }
  const logger = createLogger('global');
  window.addEventListener('error', (event) => {
    logger.error('Unhandled error', event.error ?? event.message);
  });
  window.addEventListener('unhandledrejection', (event) => {
    logger.error('Unhandled promise rejection', event.reason);
  });
}
