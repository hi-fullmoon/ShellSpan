export interface AgentMemoryInventory {
  readonly totalSessions: number;
  readonly activeSessions: number;
  readonly idleSessions: number;
  readonly totalEvents: number;
  readonly estimatedEventBytes: number;
}

export interface TerminalMemoryInventory {
  readonly storeSessions: number;
  readonly controllerCount: number;
  readonly liveWebglCount: number;
  readonly configuredScrollback: number;
  readonly outputBufferCount: number;
  readonly outputBufferBytes: number;
}

export interface EditorMemoryInventory {
  readonly documentCount: number;
  readonly dirtyDocumentCount: number;
  readonly cachedEditorStates: number;
  readonly estimatedTextBytes: number;
}

export interface SftpMemoryInventory {
  readonly connectionTabs: number;
  readonly totalLoadedEntries: number;
  readonly cachedDirectories: number;
  readonly cachedEntries: number;
}

export interface DomMemoryInventory {
  readonly elementCount: number;
  readonly canvasCount: number;
  readonly estimatedCanvasBytes: number;
}

export interface FrontendMemoryInventory {
  readonly capturedAt: number;
  readonly agent: AgentMemoryInventory;
  readonly terminal: TerminalMemoryInventory;
  readonly editor: EditorMemoryInventory;
  readonly sftp: SftpMemoryInventory;
  readonly dom: DomMemoryInventory;
}

const EMPTY_AGENT: AgentMemoryInventory = {
  totalSessions: 0,
  activeSessions: 0,
  idleSessions: 0,
  totalEvents: 0,
  estimatedEventBytes: 0,
};

const EMPTY_TERMINAL: TerminalMemoryInventory = {
  storeSessions: 0,
  controllerCount: 0,
  liveWebglCount: 0,
  configuredScrollback: 0,
  outputBufferCount: 0,
  outputBufferBytes: 0,
};

const EMPTY_EDITOR: EditorMemoryInventory = {
  documentCount: 0,
  dirtyDocumentCount: 0,
  cachedEditorStates: 0,
  estimatedTextBytes: 0,
};

const EMPTY_SFTP: SftpMemoryInventory = {
  connectionTabs: 0,
  totalLoadedEntries: 0,
  cachedDirectories: 0,
  cachedEntries: 0,
};

interface MemoryInventoryProviders {
  agent?: () => AgentMemoryInventory;
  terminal?: () => TerminalMemoryInventory;
  editor?: () => EditorMemoryInventory;
  sftp?: () => SftpMemoryInventory;
}

const providers: MemoryInventoryProviders = {};

/**
 * Registers a lazy, read-only memory provider for a domain module.
 * Using registration avoids pulling heavy AI/Terminal/Editor/SFTP chunks into
 * the lightweight monitor store or startup bundle.
 */
export function registerMemoryInventoryProvider<K extends keyof MemoryInventoryProviders>(
  key: K,
  provider: MemoryInventoryProviders[K],
): void {
  providers[key] = provider;
}

function collectDomMemoryStats(): DomMemoryInventory {
  if (typeof document === 'undefined') {
    return { elementCount: 0, canvasCount: 0, estimatedCanvasBytes: 0 };
  }
  const elementCount = document.getElementsByTagName('*').length;
  const canvases = document.getElementsByTagName('canvas');
  let estimatedCanvasBytes = 0;
  for (let index = 0; index < canvases.length; index += 1) {
    const canvas = canvases[index];
    const width = Math.max(0, canvas.width || 0);
    const height = Math.max(0, canvas.height || 0);
    estimatedCanvasBytes += width * height * 4;
  }
  return {
    elementCount,
    canvasCount: canvases.length,
    estimatedCanvasBytes,
  };
}

/**
 * Collects a read-only, zero-side-effect inventory of live frontend objects
 * across registered Agent, Terminal, Code Editor, SFTP, and DOM/Canvas surfaces.
 */
export function collectFrontendMemoryInventory(now = Date.now()): FrontendMemoryInventory {
  return {
    capturedAt: now,
    agent: providers.agent ? providers.agent() : EMPTY_AGENT,
    terminal: providers.terminal ? providers.terminal() : EMPTY_TERMINAL,
    editor: providers.editor ? providers.editor() : EMPTY_EDITOR,
    sftp: providers.sftp ? providers.sftp() : EMPTY_SFTP,
    dom: collectDomMemoryStats(),
  };
}
