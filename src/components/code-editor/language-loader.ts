import { StreamLanguage, type StreamParser } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { getFileExtension } from '@/lib/sftp/sftp-preview';

type LanguageLoader = () => Promise<Extension>;

function legacyMode(loadParser: () => Promise<StreamParser<unknown>>): LanguageLoader {
  return async () => StreamLanguage.define(await loadParser());
}

const LANGUAGE_LOADERS: Readonly<Record<string, LanguageLoader>> = {
  javascript: async () => (await import('@codemirror/lang-javascript')).javascript(),
  jsx: async () => (await import('@codemirror/lang-javascript')).javascript({ jsx: true }),
  typescript: async () => (await import('@codemirror/lang-javascript')).javascript({ typescript: true }),
  tsx: async () => (await import('@codemirror/lang-javascript')).javascript({ typescript: true, jsx: true }),
  json: async () => (await import('@codemirror/lang-json')).json(),
  html: async () => (await import('@codemirror/lang-html')).html(),
  css: async () => (await import('@codemirror/lang-css')).css(),
  xml: async () => (await import('@codemirror/lang-xml')).xml(),
  markdown: async () => (await import('@codemirror/lang-markdown')).markdown(),
  python: async () => (await import('@codemirror/lang-python')).python(),
  rust: async () => (await import('@codemirror/lang-rust')).rust(),
  go: async () => (await import('@codemirror/lang-go')).go(),
  sql: async () => (await import('@codemirror/lang-sql')).sql(),
  yaml: async () => (await import('@codemirror/lang-yaml')).yaml(),
  java: async () => (await import('@codemirror/lang-java')).java(),
  cpp: async () => (await import('@codemirror/lang-cpp')).cpp(),
  php: async () => (await import('@codemirror/lang-php')).php(),
  shell: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/shell')).shell),
  dockerfile: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/dockerfile')).dockerFile),
  nginx: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/nginx')).nginx),
  toml: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/toml')).toml),
  properties: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/properties')).properties),
  diff: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/diff')).diff),
  ruby: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/ruby')).ruby),
  lua: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/lua')).lua),
  swift: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/swift')).swift),
  perl: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/perl')).perl),
  r: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/r')).r),
  clike: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/clike')).csharp),
  kotlin: legacyMode(async () => (await import('@codemirror/legacy-modes/mode/clike')).kotlin),
};

const EXTENSION_TO_LANGUAGE_KEY: Readonly<Record<string, string>> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  json: 'json',
  jsonl: 'json',
  ndjson: 'json',
  html: 'html',
  htm: 'html',
  vue: 'html',
  svelte: 'html',
  css: 'css',
  scss: 'css',
  less: 'css',
  xml: 'xml',
  svg: 'xml',
  plist: 'xml',
  md: 'markdown',
  markdown: 'markdown',
  mdown: 'markdown',
  mkd: 'markdown',
  py: 'python',
  pyi: 'python',
  rs: 'rust',
  go: 'go',
  sql: 'sql',
  yaml: 'yaml',
  yml: 'yaml',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  c: 'cpp',
  h: 'cpp',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'clike',
  php: 'php',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  env: 'properties',
  ini: 'properties',
  cfg: 'properties',
  conf: 'properties',
  properties: 'properties',
  toml: 'toml',
  dockerfile: 'dockerfile',
  nginx: 'nginx',
  diff: 'diff',
  patch: 'diff',
  rb: 'ruby',
  lua: 'lua',
  swift: 'swift',
  pl: 'perl',
  pm: 'perl',
  r: 'r',
};

const languageCache = new Map<string, Promise<Extension>>();

export function resolveCodeEditorLanguageKey(fileName?: string): string | null {
  if (!fileName) return null;
  const normalized = fileName.trim().toLowerCase();
  const baseName = normalized.split(/[/\\]/).pop() ?? normalized;
  if (baseName === 'dockerfile' || baseName.startsWith('dockerfile.')) return 'dockerfile';
  if (baseName === 'nginx.conf' || baseName.endsWith('.nginx.conf')) return 'nginx';
  if (baseName === '.env' || baseName.startsWith('.env.')) return 'properties';
  if (baseName === '.gitignore' || baseName === '.dockerignore' || baseName === '.npmrc') return 'properties';
  if (baseName === 'makefile' || baseName === 'gnumakefile') return 'shell';

  const extension = getFileExtension(baseName);
  if (!extension) return null;
  return Object.prototype.hasOwnProperty.call(EXTENSION_TO_LANGUAGE_KEY, extension)
    ? EXTENSION_TO_LANGUAGE_KEY[extension]
    : null;
}

export function loadCodeEditorLanguage(fileName?: string): Promise<Extension | null> {
  const key = resolveCodeEditorLanguageKey(fileName);
  if (!key) return Promise.resolve(null);
  const loader = LANGUAGE_LOADERS[key];
  if (!loader) return Promise.resolve(null);

  let pending = languageCache.get(key);
  if (!pending) {
    pending = loader().catch(() => []);
    languageCache.set(key, pending);
  }
  return pending;
}
