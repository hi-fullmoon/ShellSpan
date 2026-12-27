import {
  ArchiveIcon,
  AudioLinesIcon,
  BinaryIcon,
  BracesIcon,
  FileCode2Icon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  FilmIcon,
  Table2Icon,
  TypeIcon,
  type LucideIcon,
} from 'lucide-react';

export type SftpPreviewKind =
  | 'text'
  | 'markdown'
  | 'data'
  | 'image'
  | 'audio'
  | 'video'
  | 'pdf'
  | 'font'
  | 'document'
  | 'spreadsheet'
  | 'presentation'
  | 'archive'
  | 'binary'
  | 'unavailable';

export interface SftpPreviewDescriptor {
  kind: SftpPreviewKind;
  mimeType: string;
  extension: string;
  icon: LucideIcon;
}

const MIME_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
  svg: 'image/svg+xml',
  apng: 'image/apng', jfif: 'image/jpeg', tif: 'image/tiff', tiff: 'image/tiff',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', opus: 'audio/ogg',
  aif: 'audio/aiff', aiff: 'audio/aiff', caf: 'audio/x-caf',
  mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime',
  m4v: 'video/x-m4v', mpg: 'video/mpeg', mpeg: 'video/mpeg', mkv: 'video/x-matroska',
  pdf: 'application/pdf',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  zip: 'application/zip', gz: 'application/gzip', tgz: 'application/gzip',
  tar: 'application/x-tar', bz2: 'application/x-bzip2', xz: 'application/x-xz',
  '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'bmp', 'ico', 'avif', 'apng', 'tif', 'tiff', 'svg']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac', 'opus', 'aif', 'aiff', 'caf']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'ogv', 'mov', 'm4v', 'mpg', 'mpeg', 'mkv']);
const ARCHIVE_EXTENSIONS = new Set(['zip', 'gz', 'tgz', 'tar', 'bz2', 'xz', '7z', 'rar']);
const FONT_EXTENSIONS = new Set(['woff', 'woff2', 'ttf', 'otf']);
const CODE_EXTENSIONS = new Set([
  'c', 'cc', 'cpp', 'cs', 'css', 'dart', 'go', 'graphql', 'h', 'hpp', 'html',
  'java', 'js', 'jsx', 'kt', 'kts', 'lua', 'php', 'py', 'rb', 'rs', 'scss',
  'sh', 'sql', 'svelte', 'swift', 'ts', 'tsx', 'vue', 'xml', 'yaml', 'yml',
]);
const DATA_EXTENSIONS = new Set(['csv', 'json', 'jsonl', 'ndjson', 'toml', 'tsv']);
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mdown', 'mkd']);
const DANGEROUS_REMOTE_OPEN_EXTENSIONS = new Set([
  'app', 'appimage', 'bash', 'bat', 'cmd', 'com', 'command', 'cpl', 'csh',
  'desktop', 'dmg', 'exe', 'hta', 'inetloc', 'jar', 'jse', 'ksh', 'lnk',
  'msi', 'msp', 'pif', 'pkg', 'ps1', 'psd1', 'psm1', 'reg', 'run', 'scr',
  'sh', 'terminal', 'vbe', 'vbs', 'webloc', 'wsf', 'wsh', 'zsh',
]);

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // "%PDF-"

export function hasPdfMagicHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 1024);
  if (limit < PDF_MAGIC.length) return false;
  for (let offset = 0; offset <= limit - PDF_MAGIC.length; offset += 1) {
    let matched = true;
    for (let index = 0; index < PDF_MAGIC.length; index += 1) {
      if (bytes[offset + index] !== PDF_MAGIC[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

export function isDangerousRemoteOpenFileName(name: string): boolean {
  const extension = getFileExtension(name);
  return extension.length > 0 && DANGEROUS_REMOTE_OPEN_EXTENSIONS.has(extension);
}

export function getFileExtension(name: string): string {
  const normalized = name.trim().toLowerCase();
  const lastSegment = normalized.split('/').pop() ?? normalized;
  if (!lastSegment.includes('.')) return lastSegment === 'readme' ? 'readme' : '';
  return lastSegment.slice(lastSegment.lastIndexOf('.') + 1);
}

export function getSftpPreviewDescriptor(
  name: string,
  contentEncoding: 'utf8' | 'base64' | 'binary' | 'none',
): SftpPreviewDescriptor {
  const extension = getFileExtension(name);
  if (contentEncoding === 'none') {
    return { kind: 'unavailable', mimeType: 'application/octet-stream', extension, icon: FileIcon };
  }
  if (IMAGE_EXTENSIONS.has(extension)) {
    return { kind: 'image', mimeType: MIME_TYPES[extension], extension, icon: FileImageIcon };
  }
  if (AUDIO_EXTENSIONS.has(extension)) {
    return { kind: 'audio', mimeType: MIME_TYPES[extension], extension, icon: AudioLinesIcon };
  }
  if (VIDEO_EXTENSIONS.has(extension)) {
    return { kind: 'video', mimeType: MIME_TYPES[extension], extension, icon: FilmIcon };
  }
  if (extension === 'pdf') {
    return { kind: 'pdf', mimeType: MIME_TYPES.pdf, extension, icon: FileTextIcon };
  }
  if (FONT_EXTENSIONS.has(extension)) {
    return { kind: 'font', mimeType: MIME_TYPES[extension], extension, icon: TypeIcon };
  }
  if (ARCHIVE_EXTENSIONS.has(extension)) {
    return { kind: 'archive', mimeType: MIME_TYPES[extension], extension, icon: ArchiveIcon };
  }
  if (contentEncoding === 'utf8') {
    if (extension === 'doc') {
      return { kind: 'document', mimeType: MIME_TYPES.doc, extension, icon: FileTextIcon };
    }
    if (MARKDOWN_EXTENSIONS.has(extension)) {
      return { kind: 'markdown', mimeType: 'text/markdown;charset=utf-8', extension, icon: FileTextIcon };
    }
    if (DATA_EXTENSIONS.has(extension)) {
      const isJson = extension === 'json' || extension === 'jsonl' || extension === 'ndjson';
      return { kind: isJson ? 'text' : 'data', mimeType: 'text/plain;charset=utf-8', extension, icon: isJson ? BracesIcon : Table2Icon };
    }
    const icon = CODE_EXTENSIONS.has(extension) ? FileCode2Icon : FileTextIcon;
    return { kind: 'text', mimeType: 'text/plain;charset=utf-8', extension, icon };
  }
  if (extension === 'docx') {
    return { kind: 'document', mimeType: MIME_TYPES.docx, extension, icon: FileTextIcon };
  }
  if (extension === 'xlsx') {
    return { kind: 'spreadsheet', mimeType: MIME_TYPES.xlsx, extension, icon: Table2Icon };
  }
  if (extension === 'pptx') {
    return { kind: 'presentation', mimeType: MIME_TYPES.pptx, extension, icon: FileImageIcon };
  }
  return {
    kind: 'binary',
    mimeType: MIME_TYPES[extension] ?? 'application/octet-stream',
    extension,
    icon: BinaryIcon,
  };
}

export function createPreviewDataUrl(content: string, mimeType: string): string {
  return `data:${mimeType};base64,${content}`;
}

export function formatHexPreviewRows(content: string | Uint8Array, byteLimit = 4096) {
  let sourceBytes: Uint8Array;
  if (content instanceof Uint8Array) {
    sourceBytes = content.subarray(0, byteLimit);
  } else {
    const encodedLimit = Math.ceil(byteLimit / 3) * 4;
    const decoded = atob(content.slice(0, encodedLimit));
    const decodedLen = Math.min(decoded.length, byteLimit);
    sourceBytes = new Uint8Array(decodedLen);
    for (let index = 0; index < decodedLen; index += 1) {
      sourceBytes[index] = decoded.charCodeAt(index);
    }
  }
  const length = sourceBytes.length;
  const rows: { offset: string; hex: string; ascii: string }[] = [];
  for (let offset = 0; offset < length; offset += 16) {
    const end = Math.min(offset + 16, length);
    const slice = sourceBytes.subarray(offset, end);
    const bytes = Array.from(slice);
    const hex = bytes.map((byte, index) => {
      const pair = byte.toString(16).padStart(2, '0');
      return index === 8 ? ` ${pair}` : pair;
    }).join(' ');
    const ascii = bytes
      .map((byte) => (byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.'))
      .join('');
    rows.push({ offset: offset.toString(16).padStart(8, '0'), hex, ascii });
  }
  return rows;
}
