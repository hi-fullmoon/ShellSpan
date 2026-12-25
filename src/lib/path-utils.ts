export interface PathSegment {
  name: string;
  path: string;
}

export interface ParsedPath {
  normalized: string;
  rootLabel: string;
  rootPath: string;
  segments: PathSegment[];
}

export function isWindowsVerbatimPath(path: string): boolean {
  return path.startsWith('\\\\?\\') || path.startsWith('//?/');
}

/**
 * Strips Windows extended-length verbatim prefixes (`\\?\`, `\\?\UNC\`, `//?/`)
 * and normalizes slashes only when the path actually carries a Windows verbatim
 * prefix, leaving POSIX paths (including filenames containing `\`) intact.
 */
export function stripWindowsVerbatimPath(path: string): string {
  return isWindowsVerbatimPath(path) ? normalizePortablePath(path) : path;
}

/**
 * Formats a local path for display without corrupting POSIX local paths that
 * contain literal backslashes: Windows verbatim, drive, and UNC paths are
 * normalized to portable slash form; POSIX paths are returned as-is.
 */
export function formatDisplayLocalPath(path: string): string {
  if (
    isWindowsVerbatimPath(path)
    || /^[A-Za-z]:[\\/]/.test(path)
    || path.startsWith('\\\\')
  ) {
    return normalizePortablePath(path);
  }
  return path;
}

/**
 * Converts platform-specific local paths to the slash-separated format used by
 * the UI and Tauri command payloads.
 */
export function normalizePortablePath(path: string): string {
  let normalized = path.replace(/\\/g, '/');

  if (normalized.toUpperCase().startsWith('//?/UNC/')) {
    normalized = `//${normalized.slice(8)}`;
  } else if (normalized.startsWith('//?/')) {
    normalized = normalized.slice(4);
  }

  return normalized;
}

export function parsePortablePath(path: string): ParsedPath {
  const isPosixAbsolute = path.startsWith('/') && !path.startsWith('//');
  const normalized = isPosixAbsolute ? path : normalizePortablePath(path);
  const driveMatch = normalized.match(/^([A-Za-z]:)(?:\/|$)/);
  const uncMatch = normalized.match(/^\/\/([^/]+)\/([^/]+)(?:\/|$)/);

  let rootLabel = '/';
  let rootPath = '/';
  let remainder = normalized.replace(/^\/+/, '');

  if (driveMatch) {
    rootLabel = `${driveMatch[1]}/`;
    rootPath = rootLabel;
    remainder = normalized.slice(driveMatch[0].length);
  } else if (uncMatch) {
    rootLabel = `//${uncMatch[1]}/${uncMatch[2]}/`;
    rootPath = rootLabel;
    remainder = normalized.slice(uncMatch[0].length);
  }

  const names = remainder.split('/').filter(Boolean);
  const segments = names.map((name, index) => ({
    name,
    path: `${rootPath}${names.slice(0, index + 1).join('/')}`,
  }));

  return { normalized, rootLabel, rootPath, segments };
}

export function posixBaseName(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed) return path;
  const lastSlash = trimmed.lastIndexOf('/');
  return lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
}

export function portableBaseName(path: string): string {
  if (path.startsWith('/') && !path.startsWith('//')) {
    return posixBaseName(path);
  }
  const normalized = normalizePortablePath(path).replace(/\/+$/, '');
  if (!normalized) return path;
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

/**
 * Splits a remote POSIX path without applying local Windows path rules.
 *
 * In particular, a backslash is a valid POSIX filename character and a
 * leading double slash is not a UNC share. Segment targets are sliced from
 * the original path so breadcrumb navigation does not silently rewrite either
 * form.
 */
export function parsePosixPath(path: string): ParsedPath {
  const segments = Array.from(path.matchAll(/[^/]+/g), (match) => {
    const end = (match.index ?? 0) + match[0].length;
    return {
      name: match[0],
      path: path.slice(0, end),
    };
  });

  return {
    normalized: path,
    rootLabel: '/',
    rootPath: '/',
    segments,
  };
}

export function parentPortablePath(path: string): string {
  const parsed = parsePortablePath(path);
  if (parsed.segments.length <= 1) return parsed.rootPath;
  return parsed.segments[parsed.segments.length - 2].path;
}

export function parentPosixPath(path: string): string {
  const parsed = parsePosixPath(path);
  if (parsed.segments.length <= 1) return parsed.rootPath;
  return parsed.segments[parsed.segments.length - 2].path;
}

export function isPortableRootPath(path?: string): boolean {
  return !path || parsePortablePath(path).segments.length === 0;
}

export function isPosixRootPath(path?: string): boolean {
  return !path || parsePosixPath(path).segments.length === 0;
}
