import {
  invokeClearSftpWorkspace,
  invokeSaveSftpWorkspace,
} from '@/lib/ipc/tauri';

let pendingSnapshot: string | null = null;
let lastSavedSnapshot: string | null = null;
let operationQueue: Promise<void> = Promise.resolve();

function enqueue(operation: () => Promise<void>): Promise<void> {
  const next = operationQueue.catch(() => {}).then(operation);
  operationQueue = next;
  return next;
}

export function stageSftpWorkspace(snapshot: string): boolean {
  if (snapshot === lastSavedSnapshot) {
    pendingSnapshot = null;
    return false;
  }
  if (snapshot === pendingSnapshot) {
    return false;
  }
  pendingSnapshot = snapshot;
  return true;
}

export function flushSftpWorkspace(): Promise<void> {
  if (pendingSnapshot === null) return operationQueue;
  const snapshot = pendingSnapshot;
  pendingSnapshot = null;
  if (snapshot === lastSavedSnapshot) return operationQueue;
  return enqueue(async () => {
    await invokeSaveSftpWorkspace(snapshot);
    lastSavedSnapshot = snapshot;
  });
}

export function clearSftpWorkspace(): Promise<void> {
  pendingSnapshot = null;
  lastSavedSnapshot = null;
  return enqueue(invokeClearSftpWorkspace);
}
