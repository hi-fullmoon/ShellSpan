import { getFileExtension } from './sftp-preview';

const LANGUAGES: Readonly<Record<string, string>> = {
  ts: 'typescript', tsx: 'typescript', typescript: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', javascript: 'javascript',
  json: 'json', jsonl: 'json', ndjson: 'json',
  sh: 'bash', bash: 'bash', zsh: 'bash', shell: 'bash',
  py: 'python', python: 'python', rs: 'rust', rust: 'rust',
  go: 'go', golang: 'go', java: 'java', kt: 'kotlin', kts: 'kotlin', kotlin: 'kotlin',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', cs: 'csharp', csharp: 'csharp',
  css: 'css', scss: 'scss', less: 'less',
  html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', vue: 'xml',
  yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini', env: 'ini',
  graphql: 'graphql', gql: 'graphql', sql: 'sql',
  rb: 'ruby', ruby: 'ruby', php: 'php', lua: 'lua', dart: 'dart', swift: 'swift',
  md: 'markdown', markdown: 'markdown', mdown: 'markdown', mkd: 'markdown',
  diff: 'diff', patch: 'diff', pl: 'perl', perl: 'perl', r: 'r',
  dockerfile: 'dockerfile', makefile: 'makefile',
};

const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 8;
const HIGHLIGHT_TIMEOUT_MS = 10_000;
const HIGHLIGHT_WORKER_IDLE_TTL_MS = 30_000;
const cache = new Map<string, { html: string; bytes: number }>();
let cacheBytes = 0;

interface HighlightJob {
  key: string;
  content: string;
  language: string;
  signal?: AbortSignal;
  resolve: (html: string | null) => void;
}

let sharedHighlightWorker: Worker | null = null;
let sharedHighlightWorkerCtor: typeof Worker | null = null;
let highlightIdleTimer: ReturnType<typeof setTimeout> | undefined;
let activeHighlightJob: HighlightJob | null = null;
const highlightQueue: HighlightJob[] = [];

function clearHighlightIdleTimer(): void {
  if (highlightIdleTimer !== undefined) {
    clearTimeout(highlightIdleTimer);
    highlightIdleTimer = undefined;
  }
}

function disposeHighlightWorker(): void {
  clearHighlightIdleTimer();
  if (sharedHighlightWorker) {
    sharedHighlightWorker.onmessage = null;
    sharedHighlightWorker.onerror = null;
    sharedHighlightWorker.onmessageerror = null;
    sharedHighlightWorker.terminate();
    sharedHighlightWorker = null;
    sharedHighlightWorkerCtor = null;
  }
}

function scheduleHighlightWorkerIdleDispose(): void {
  clearHighlightIdleTimer();
  if (!sharedHighlightWorker || activeHighlightJob || highlightQueue.length > 0) return;
  highlightIdleTimer = setTimeout(() => {
    highlightIdleTimer = undefined;
    if (!activeHighlightJob && highlightQueue.length === 0) {
      disposeHighlightWorker();
    }
  }, HIGHLIGHT_WORKER_IDLE_TTL_MS);
}

function acquireHighlightWorker(): Worker {
  clearHighlightIdleTimer();
  if (sharedHighlightWorker && sharedHighlightWorkerCtor === Worker) {
    return sharedHighlightWorker;
  }
  disposeHighlightWorker();
  sharedHighlightWorker = new Worker(
    new URL('./sftp-code-highlight.worker.ts', import.meta.url),
    { type: 'module' },
  );
  sharedHighlightWorkerCtor = Worker;
  return sharedHighlightWorker;
}

function pumpHighlightQueue(): void {
  if (activeHighlightJob) return;
  while (highlightQueue.length > 0) {
    const next = highlightQueue.shift()!;
    if (next.signal?.aborted) {
      next.resolve(null);
      continue;
    }
    const cached = cache.get(next.key);
    if (cached) {
      cache.delete(next.key);
      cache.set(next.key, cached);
      next.resolve(cached.html);
      continue;
    }

    activeHighlightJob = next;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (html: string | null, terminateWorker: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      next.signal?.removeEventListener('abort', onAbort);
      if (terminateWorker) {
        disposeHighlightWorker();
      } else if (sharedHighlightWorker) {
        sharedHighlightWorker.onmessage = null;
        sharedHighlightWorker.onerror = null;
        sharedHighlightWorker.onmessageerror = null;
      }
      if (activeHighlightJob === next) {
        activeHighlightJob = null;
      }
      if (html !== null) remember(next.key, html);
      next.resolve(html);
      pumpHighlightQueue();
      scheduleHighlightWorkerIdleDispose();
    };
    const onAbort = (): void => finish(null, true);

    try {
      const worker = acquireHighlightWorker();
      next.signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish(null, true), HIGHLIGHT_TIMEOUT_MS);
      worker.onmessage = (event: MessageEvent<unknown>) =>
        finish(typeof event.data === 'string' ? event.data : null, false);
      worker.onerror = (event) => {
        event.preventDefault();
        finish(null, true);
      };
      worker.onmessageerror = () => finish(null, true);
      worker.postMessage({ content: next.content, language: next.language });
      return;
    } catch {
      finish(null, true);
      return;
    }
  }
  scheduleHighlightWorkerIdleDispose();
}

const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  ts: 'TypeScript', tsx: 'TSX',
  js: 'JavaScript', jsx: 'JSX', mjs: 'JavaScript', cjs: 'JavaScript',
  json: 'JSON', jsonl: 'JSONL', ndjson: 'NDJSON',
  sh: 'Shell', bash: 'Bash', zsh: 'Zsh',
  py: 'Python', rs: 'Rust', go: 'Go', java: 'Java', kt: 'Kotlin', kts: 'Kotlin',
  c: 'C', h: 'C', cc: 'C++', cpp: 'C++', cxx: 'C++', hpp: 'C++', cs: 'C#',
  css: 'CSS', scss: 'SCSS', less: 'Less',
  html: 'HTML', htm: 'HTML', xml: 'XML', svg: 'SVG', vue: 'Vue',
  yaml: 'YAML', yml: 'YAML', toml: 'TOML', ini: 'INI', env: 'Env',
  graphql: 'GraphQL', gql: 'GraphQL', sql: 'SQL',
  rb: 'Ruby', php: 'PHP', lua: 'Lua', dart: 'Dart', swift: 'Swift',
  md: 'Markdown', markdown: 'Markdown', mdown: 'Markdown', mkd: 'Markdown',
  diff: 'Diff', patch: 'Diff', pl: 'Perl', r: 'R',
};

export function getSftpCodeLanguage(fileName?: string): string | undefined {
  if (!fileName) return undefined;
  const name = fileName.trim().toLowerCase();
  if (name === 'dockerfile') return 'dockerfile';
  if (name === 'makefile') return 'makefile';
  const extension = getFileExtension(name);
  return Object.prototype.hasOwnProperty.call(LANGUAGES, extension) ? LANGUAGES[extension] : undefined;
}

export function getSftpCodeLanguageLabel(fileName?: string): string | undefined {
  if (!fileName) return undefined;
  const name = fileName.trim().toLowerCase();
  if (name === 'dockerfile') return 'Dockerfile';
  if (name === 'makefile') return 'Makefile';
  const extension = getFileExtension(name);
  return Object.prototype.hasOwnProperty.call(LANGUAGE_LABELS, extension) ? LANGUAGE_LABELS[extension] : undefined;
}

function remember(key: string, html: string): void {
  const bytes = (key.length + html.length) * 2;
  if (bytes > MAX_CACHE_BYTES) return;
  const previous = cache.get(key);
  if (previous) {
    cacheBytes -= previous.bytes;
    cache.delete(key);
  }
  cache.set(key, { html, bytes });
  cacheBytes += bytes;
  while (cacheBytes > MAX_CACHE_BYTES || cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.entries().next().value;
    if (!oldest) break;
    cache.delete(oldest[0]);
    cacheBytes -= oldest[1].bytes;
  }
}

export function getCachedSftpCodeHighlight(
  content: string,
  fileName?: string,
): string | null {
  const language = getSftpCodeLanguage(fileName);
  if (!language || !content) return null;
  return cache.get(`${language}\0${content}`)?.html ?? null;
}

export function highlightSftpCode(
  content: string,
  fileName?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const language = getSftpCodeLanguage(fileName);
  if (!language || !content || signal?.aborted) return Promise.resolve(null);
  const key = `${language}\0${content}`;
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return Promise.resolve(cached.html);
  }
  if (typeof Worker === 'undefined') return Promise.resolve(null);

  return new Promise((resolve) => {
    highlightQueue.push({ key, content, language, signal, resolve });
    pumpHighlightQueue();
  });
}
