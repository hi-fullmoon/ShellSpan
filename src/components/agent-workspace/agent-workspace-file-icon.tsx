import type { ReactNode } from 'react';
import {
  FileCode2Icon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  SettingsIcon,
} from 'lucide-react';
import { getFileExtension } from '@/lib/sftp/sftp-preview';
import { cn } from '@/lib/utils';

interface FileBadgeSpec {
  readonly label: string;
  readonly className: string;
}

const LANGUAGE_BADGES: Readonly<Record<string, FileBadgeSpec>> = {
  ts: { label: 'TS', className: 'text-sky-600 dark:text-sky-400' },
  tsx: { label: 'TSX', className: 'text-sky-600 dark:text-sky-400' },
  js: { label: 'JS', className: 'text-amber-600 dark:text-amber-400' },
  jsx: { label: 'JSX', className: 'text-amber-600 dark:text-amber-400' },
  mjs: { label: 'JS', className: 'text-amber-600 dark:text-amber-400' },
  cjs: { label: 'JS', className: 'text-amber-600 dark:text-amber-400' },
  rs: { label: 'RS', className: 'text-orange-600 dark:text-orange-400' },
  py: { label: 'PY', className: 'text-blue-600 dark:text-blue-400' },
  go: { label: 'GO', className: 'text-cyan-600 dark:text-cyan-400' },
  json: { label: '{}', className: 'text-emerald-600 dark:text-emerald-400' },
  css: { label: 'CSS', className: 'text-indigo-600 dark:text-indigo-400' },
  scss: { label: 'CSS', className: 'text-pink-600 dark:text-pink-400' },
  html: { label: '<>', className: 'text-orange-600 dark:text-orange-400' },
  md: { label: 'MD', className: 'text-violet-600 dark:text-violet-400' },
  markdown: { label: 'MD', className: 'text-violet-600 dark:text-violet-400' },
  mdx: { label: 'MDX', className: 'text-violet-600 dark:text-violet-400' },
  sh: { label: 'SH', className: 'text-emerald-600 dark:text-emerald-400' },
  zsh: { label: 'SH', className: 'text-emerald-600 dark:text-emerald-400' },
  bash: { label: 'SH', className: 'text-emerald-600 dark:text-emerald-400' },
  sql: { label: 'SQL', className: 'text-teal-600 dark:text-teal-400' },
  vue: { label: 'VUE', className: 'text-emerald-600 dark:text-emerald-400' },
};

const CONFIG_EXTENSIONS = new Set([
  'env', 'local', 'ini', 'conf', 'cfg', 'toml', 'yaml', 'yml', 'lock', 'rc',
]);

const CODE_EXTENSIONS = new Set([
  'java', 'kt', 'swift', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php',
  'fish', 'less', 'xml', 'svelte', 'zig', 'lua', 'r', 'dart',
]);

const IMAGE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'avif', 'bmp',
]);

const TEXT_EXTENSIONS = new Set(['txt', 'log', 'csv', 'tsv']);

function extractBasename(path: string): string {
  const trimmed = path.trim();
  const segments = trimmed.split(/[/\\]+/).filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : trimmed;
}

function isConfigFile(path: string, ext: string): boolean {
  const base = extractBasename(path).toLowerCase();
  if (base.startsWith('.env') || base.endsWith('rc') || base.startsWith('.')) {
    return !LANGUAGE_BADGES[ext] && !CODE_EXTENSIONS.has(ext) && !IMAGE_EXTENSIONS.has(ext);
  }
  return CONFIG_EXTENSIONS.has(ext);
}

export function AgentWorkspaceFileIcon({
  path,
  className,
}: {
  readonly path: string;
  readonly className?: string;
}): ReactNode {
  const ext = getFileExtension(path);
  const badge = LANGUAGE_BADGES[ext];
  if (badge) {
    return (
      <span
        aria-hidden="true"
        data-slot="agent-workspace-file-badge"
        className={cn(
          'inline-flex h-3.5 min-w-4 shrink-0 items-center justify-center font-mono text-[9.5px] leading-none font-bold tracking-tight',
          badge.className,
          className,
        )}
      >
        {badge.label}
      </span>
    );
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    return <FileImageIcon aria-hidden="true" className={cn('size-3.5 shrink-0', className)} />;
  }
  if (isConfigFile(path, ext)) {
    return <SettingsIcon aria-hidden="true" className={cn('size-3.5 shrink-0 text-muted-foreground', className)} />;
  }
  if (CODE_EXTENSIONS.has(ext)) {
    return <FileCode2Icon aria-hidden="true" className={cn('size-3.5 shrink-0', className)} />;
  }
  if (TEXT_EXTENSIONS.has(ext)) {
    return <FileTextIcon aria-hidden="true" className={cn('size-3.5 shrink-0', className)} />;
  }
  return <FileIcon aria-hidden="true" className={cn('size-3.5 shrink-0', className)} />;
}

export function normalizeAgentWorkspaceSlashes(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/\/+$/u, '');
}

export function isAbsoluteFocusPath(path: string): boolean {
  const trimmed = path.trim();
  return trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(trimmed);
}

export function joinWorkspacePath(
  workspaceRoot: string | null | undefined,
  filePath: string,
): string | null {
  const trimmed = filePath.trim();
  if (!trimmed) return null;
  if (isAbsoluteFocusPath(trimmed)) return trimmed;
  const root = workspaceRoot?.trim();
  if (!root) return null;
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  const cleanRoot = root.replace(/[\\/]+$/u, '');
  const cleanRel = trimmed.replace(/^[\\/]+/u, '');
  return `${cleanRoot}${separator}${cleanRel}`;
}

export function toWorkspaceRelativePath(
  filePath: string,
  workspaceRoot?: string | null,
): string {
  const normalizedFile = normalizeAgentWorkspaceSlashes(filePath);
  const normalizedRoot = workspaceRoot ? normalizeAgentWorkspaceSlashes(workspaceRoot) : '';
  if (!normalizedRoot) return normalizedFile;
  if (normalizedFile === normalizedRoot) return normalizedFile;
  if (normalizedFile.startsWith(`${normalizedRoot}/`)) {
    return normalizedFile.slice(normalizedRoot.length + 1);
  }
  return normalizedFile;
}

export interface FocusBreadcrumbParts {
  readonly directories: readonly string[];
  readonly fileName: string;
}

/**
 * Build compact breadcrumb segments for a file path.
 * When inside `workspaceRoot`, prefixes with the workspace folder name
 * (e.g. `ShellSpan > src > locales > zh-CN.ts`).
 */
export function buildAgentWorkspaceBreadcrumbParts(
  filePath: string,
  workspaceRoot?: string | null,
): FocusBreadcrumbParts {
  const normalizedFile = normalizeAgentWorkspaceSlashes(filePath);
  const normalizedRoot = workspaceRoot ? normalizeAgentWorkspaceSlashes(workspaceRoot) : '';

  if (normalizedRoot && normalizedFile.startsWith(`${normalizedRoot}/`)) {
    const rootName = normalizedRoot.split('/').filter(Boolean).pop() ?? normalizedRoot;
    const relSegments = normalizedFile.slice(normalizedRoot.length + 1).split('/').filter(Boolean);
    if (relSegments.length > 0) {
      return {
        directories: [rootName, ...relSegments.slice(0, -1)],
        fileName: relSegments[relSegments.length - 1],
      };
    }
  }

  const segments = normalizedFile.split('/').filter(Boolean);
  if (segments.length === 0) {
    return { directories: [], fileName: filePath.trim() };
  }
  if (segments.length === 1) {
    return { directories: [], fileName: segments[0] };
  }
  const MAX_DIR_SEGMENTS = 3;
  const dirs = segments.slice(0, -1);
  const compactDirs = dirs.length > MAX_DIR_SEGMENTS
    ? dirs.slice(-MAX_DIR_SEGMENTS)
    : dirs;
  return {
    directories: compactDirs,
    fileName: segments[segments.length - 1],
  };
}
