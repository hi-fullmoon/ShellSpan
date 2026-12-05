import {
  invokeClearTerminalWorkspace,
  invokeSaveTerminalWorkspace,
} from '@/lib/ipc/tauri';

let pendingSnapshot: string | null = null;
let lastSavedSnapshot: string | null = null;
let operationQueue: Promise<void> = Promise.resolve();

function enqueue(operation: () => Promise<void>): Promise<void> {
  const next = operationQueue.catch(() => {}).then(operation);
  operationQueue = next;
  return next;
}

export function stageTerminalWorkspace(snapshot: string): void {
  if (snapshot === lastSavedSnapshot) {
    pendingSnapshot = null;
    return;
  }
  pendingSnapshot = snapshot;
}

export function flushTerminalWorkspace(): Promise<void> {
  if (pendingSnapshot === null) return operationQueue;
  const snapshot = pendingSnapshot;
  pendingSnapshot = null;
  if (snapshot === lastSavedSnapshot) return operationQueue;
  return enqueue(async () => {
    try {
      await invokeSaveTerminalWorkspace(snapshot);
      lastSavedSnapshot = snapshot;
    } catch (error) {
      if (pendingSnapshot === null) {
        pendingSnapshot = snapshot;
      }
      throw error;
    }
  });
}

export function clearTerminalWorkspace(): Promise<void> {
  pendingSnapshot = null;
  lastSavedSnapshot = null;
  return enqueue(invokeClearTerminalWorkspace);
}
