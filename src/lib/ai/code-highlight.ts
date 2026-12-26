import hljs from 'highlight.js/lib/common';

export const HIGHLIGHT_CODE_LIMIT = 32 * 1024;
export const SYNC_CODE_HIGHLIGHT_LIMIT = 4 * 1024;

const MAX_CODE_HIGHLIGHT_CACHE_ENTRIES = 512;
const MAX_CODE_HIGHLIGHT_CACHE_BYTES = 4 * 1024 * 1024;
const HIGHLIGHT_FRAME_BUDGET_MS = 6;

const HIGHLIGHT_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  vue: 'xml',
  svg: 'xml',
  mjs: 'javascript',
  cjs: 'javascript',
  docker: 'dockerfile',
  dotenv: 'ini',
  env: 'ini',
  conf: 'ini',
  cfg: 'ini',
  shellsession: 'bash',
  console: 'bash',
  ps1: 'powershell',
  pwsh: 'powershell',
};

const languageResolutionCache = new Map<string, string | null>();
const blockHtmlCache = new Map<string, { readonly html: string; readonly bytes: number }>();
let cachedHtmlBytes = 0;

interface CodeHighlightJob {
  readonly language: string;
  readonly code: string;
  readonly key: string;
  cancelled: boolean;
  readonly onComplete: (html: string | null) => void;
}

const pendingJobs: CodeHighlightJob[] = [];
let scheduledPumpHandle: number | null = null;
let scheduledViaRaf = false;

export function resolveCodeHighlightLanguage(language: string): string | null {
  const normalized = language.trim().toLowerCase();
  if (!normalized) return null;
  const cached = languageResolutionCache.get(normalized);
  if (cached !== undefined) return cached;
  let resolved: string | null = null;
  if (hljs.getLanguage(normalized)) {
    resolved = normalized;
  } else {
    const alias = HIGHLIGHT_LANGUAGE_ALIASES[normalized];
    resolved = alias && hljs.getLanguage(alias) ? alias : null;
  }
  if (languageResolutionCache.size >= 128) {
    const oldest = languageResolutionCache.keys().next();
    if (!oldest.done) languageResolutionCache.delete(oldest.value);
  }
  languageResolutionCache.set(normalized, resolved);
  return resolved;
}

function codeCacheKey(language: string, code: string): string {
  return `${language}\0${code.length}\0${code}`;
}

export function getCachedCodeBlockHtml(language: string, code: string): string | undefined {
  if (!code || code.length > HIGHLIGHT_CODE_LIMIT) return undefined;
  const key = codeCacheKey(language, code);
  const hit = blockHtmlCache.get(key);
  if (hit === undefined) return undefined;
  blockHtmlCache.delete(key);
  blockHtmlCache.set(key, hit);
  return hit.html;
}

function putCachedCodeBlockHtml(key: string, html: string): void {
  const bytes = key.length + html.length;
  const existing = blockHtmlCache.get(key);
  if (existing !== undefined) {
    cachedHtmlBytes -= existing.bytes;
    blockHtmlCache.delete(key);
  }
  while (
    blockHtmlCache.size >= MAX_CODE_HIGHLIGHT_CACHE_ENTRIES
    || (blockHtmlCache.size > 0 && cachedHtmlBytes + bytes > MAX_CODE_HIGHLIGHT_CACHE_BYTES)
  ) {
    const oldest = blockHtmlCache.entries().next().value;
    if (oldest === undefined) break;
    blockHtmlCache.delete(oldest[0]);
    cachedHtmlBytes -= oldest[1].bytes;
  }
  blockHtmlCache.set(key, { html, bytes });
  cachedHtmlBytes += bytes;
}

export function highlightCodeBlockSync(language: string, code: string): string | null {
  if (!code || code.length > HIGHLIGHT_CODE_LIMIT) return null;
  const resolved = resolveCodeHighlightLanguage(language);
  if (!resolved) return null;
  const key = codeCacheKey(resolved, code);
  const cached = blockHtmlCache.get(key);
  if (cached !== undefined) {
    blockHtmlCache.delete(key);
    blockHtmlCache.set(key, cached);
    return cached.html;
  }
  try {
    const html = hljs.highlight(code, { language: resolved, ignoreIllegals: true }).value;
    putCachedCodeBlockHtml(key, html);
    return html;
  } catch {
    return null;
  }
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function scheduleNextPump(): void {
  if (scheduledPumpHandle !== null || pendingJobs.length === 0) return;
  if (typeof requestAnimationFrame === 'function') {
    scheduledViaRaf = true;
    scheduledPumpHandle = requestAnimationFrame(() => {
      scheduledPumpHandle = null;
      pumpCodeHighlightJobs();
    });
  } else {
    scheduledViaRaf = false;
    scheduledPumpHandle = globalThis.setTimeout(() => {
      scheduledPumpHandle = null;
      pumpCodeHighlightJobs();
    }, 0) as unknown as number;
  }
}

function pumpCodeHighlightJobs(): void {
  const start = nowMs();
  let executed = 0;

  while (pendingJobs.length > 0) {
    const job = pendingJobs.shift()!;
    if (job.cancelled) continue;
    const cached = blockHtmlCache.get(job.key);
    let html: string | null;
    if (cached !== undefined) {
      blockHtmlCache.delete(job.key);
      blockHtmlCache.set(job.key, cached);
      html = cached.html;
    } else {
      try {
        html = hljs.highlight(job.code, { language: job.language, ignoreIllegals: true }).value;
        putCachedCodeBlockHtml(job.key, html);
      } catch {
        html = null;
      }
      executed += 1;
    }
    if (!job.cancelled) {
      job.onComplete(html);
    }
    if (executed > 0 && nowMs() - start >= HIGHLIGHT_FRAME_BUDGET_MS) {
      break;
    }
  }

  if (pendingJobs.length > 0) {
    scheduleNextPump();
  }
}

/**
 * Schedules syntax highlighting for a large Markdown code block within a
 * per-frame time budget so scrolling and input remain responsive.
 */
export function scheduleCodeBlockHighlight(
  language: string,
  code: string,
  onComplete: (html: string | null) => void,
): () => void {
  if (!code || code.length > HIGHLIGHT_CODE_LIMIT) return () => {};
  const resolved = resolveCodeHighlightLanguage(language);
  if (!resolved) return () => {};
  const key = codeCacheKey(resolved, code);
  const cached = blockHtmlCache.get(key);
  if (cached !== undefined) {
    blockHtmlCache.delete(key);
    blockHtmlCache.set(key, cached);
    onComplete(cached.html);
    return () => {};
  }
  const job: CodeHighlightJob = {
    language: resolved,
    code,
    key,
    cancelled: false,
    onComplete,
  };
  pendingJobs.push(job);
  scheduleNextPump();
  return () => {
    job.cancelled = true;
  };
}

export function clearCodeHighlightCacheForTests(): void {
  blockHtmlCache.clear();
  cachedHtmlBytes = 0;
  languageResolutionCache.clear();
  for (const job of pendingJobs) {
    job.cancelled = true;
  }
  pendingJobs.length = 0;
  if (scheduledPumpHandle !== null) {
    if (scheduledViaRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scheduledPumpHandle);
    } else {
      clearTimeout(scheduledPumpHandle);
    }
    scheduledPumpHandle = null;
  }
}
