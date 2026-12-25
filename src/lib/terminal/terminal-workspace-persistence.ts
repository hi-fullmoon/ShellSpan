import {
  invokeClearTerminalWorkspace,
  invokeSaveTerminalWorkspace,
} from '@/lib/ipc/tauri';

let pendingSnapshot: string | null = null;
let lastSavedSnapshot: string | null = null;
let clearGeneration = 0;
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
  if (pendingSnapshot === null) return operationQueue.catch(() => {});
  const snapshot = pendingSnapshot;
  pendingSnapshot = null;
  if (snapshot === lastSavedSnapshot) return operationQueue.catch(() => {});
  const generation = clearGeneration;
  return enqueue(async () => {
    if (generation !== clearGeneration) return;
    try {
      await invokeSaveTerminalWorkspace(snapshot);
      if (generation === clearGeneration) {
        lastSavedSnapshot = snapshot;
      }
    } catch (error) {
      if (generation === clearGeneration && pendingSnapshot === null) {
        pendingSnapshot = snapshot;
      }
      throw error;
    }
  });
}

export function clearTerminalWorkspace(): Promise<void> {
  clearGeneration += 1;
  pendingSnapshot = null;
  lastSavedSnapshot = null;
  return enqueue(invokeClearTerminalWorkspace);
}
