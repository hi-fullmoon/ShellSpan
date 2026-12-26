import { invokePrepareAgentImages, invokePreviewLocalFile } from '@/lib/ipc/tauri';
import type { AgentImageUpload } from '@/types/agent-image';
import { IMAGE_LIMITS } from './vision-contract';

const DIRECT_IMAGE_MIME_BY_EXTENSION = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['jfif', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
]);

const CONVERTIBLE_IMAGE_MIME_BY_EXTENSION = new Map([
  ['bmp', 'image/bmp'],
  ['tif', 'image/tiff'],
  ['tiff', 'image/tiff'],
  ['avif', 'image/avif'],
  ['heic', 'image/heic'],
  ['heif', 'image/heif'],
]);

const CONVERTIBLE_RASTER_MIMES = new Set([
  'image/tiff',
  'image/bmp',
  'image/x-ms-bmp',
  'image/heic',
  'image/heif',
  'image/avif',
]);

function localImageMime(path: string): string | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? '';
  return DIRECT_IMAGE_MIME_BY_EXTENSION.get(ext) ?? CONVERTIBLE_IMAGE_MIME_BY_EXTENSION.get(ext);
}

export function isLocalImagePath(path: string): boolean {
  return localImageMime(path) !== undefined;
}

export function isImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  return normalizeDeclaredMime(file.type).startsWith('image/') || isLocalImagePath(file.name);
}

export function clipboardImageFile(
  item: Pick<DataTransferItem, 'kind' | 'type' | 'getAsFile'>,
): File | null {
  if (item.kind !== 'file') return null;
  const file = item.getAsFile();
  if (!file) return null;
  if (isImageFile(file)) return file;
  const itemType = normalizeDeclaredMime(item.type);
  if (!itemType.startsWith('image/')) return null;
  return file instanceof Blob
    ? new File([file], file.name || 'image', { type: itemType })
    : Object.assign(Object.create(Object.getPrototypeOf(file)), file, { type: itemType });
}

export function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  return undefined;
}

function sniffConvertibleRasterMime(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 4
    && (
      (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00)
      || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
    )
  ) {
    return 'image/tiff';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }
  if (
    bytes.length >= 12
    && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
  ) {
    const declaredSize = (
      ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0
    );
    if (declaredSize !== 0 && declaredSize < 12) return undefined;
    const boxEnd = declaredSize === 0
      ? Math.min(bytes.length, 1024)
      : Math.min(declaredSize, bytes.length, 1024);
    const brands: string[] = [String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])];
    for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
      brands.push(String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
      ));
    }
    if (brands.some(brand => brand === 'avis' || brand === 'msf1' || brand === 'hevc' || brand === 'hevx')) {
      throw new Error('IMAGE_ANIMATION_UNSUPPORTED');
    }
    if (brands.includes('avif')) return 'image/avif';
    if (brands.some(brand => brand === 'heic' || brand === 'heix' || brand === 'mif1' || brand === 'heif')) {
      return 'image/heic';
    }
  }
  return undefined;
}

function normalizeDeclaredMime(mime: string): string {
  const lowered = mime.trim().toLowerCase();
  if (lowered === 'image/jpg') return 'image/jpeg';
  return lowered;
}

async function rasterizeToPng(
  bytes: Uint8Array,
  mime: string,
  isCurrent: () => boolean,
): Promise<Uint8Array<ArrayBuffer> | null | undefined> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return undefined;
  let bitmap: ImageBitmap | null = null;
  try {
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    bitmap = await createImageBitmap(new Blob([buffer], { type: mime }));
    if (!isCurrent()) return null;
    if (
      bitmap.width === 0
      || bitmap.height === 0
      || bitmap.width > IMAGE_LIMITS.maxSourceDimension
      || bitmap.height > IMAGE_LIMITS.maxSourceDimension
      || bitmap.width * bitmap.height > IMAGE_LIMITS.maxSourcePixels
    ) {
      throw new Error('IMAGE_PIXEL_LIMIT');
    }
    const scale = Math.min(
      Math.sqrt(IMAGE_LIMITS.maxNormalizedPixels / (bitmap.width * bitmap.height)),
      IMAGE_LIMITS.maxNormalizedDimension / Math.max(bitmap.width, bitmap.height),
      1,
    );
    const width = Math.max(1, Math.floor(bitmap.width * scale));
    const height = Math.max(1, Math.floor(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return undefined;
    context.drawImage(bitmap, 0, 0, width, height);
    const pngBlob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!isCurrent()) return null;
    if (!pngBlob) return undefined;
    const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
    if (!isCurrent()) return null;
    if (pngBytes.length === 0) return undefined;
    if (pngBytes.length > IMAGE_LIMITS.maxSourceBytes) throw new Error('IMAGE_SOURCE_LIMIT');
    return pngBytes;
  } catch (error) {
    const message = String(error);
    if (message.includes('IMAGE_PIXEL_LIMIT') || message.includes('IMAGE_SOURCE_LIMIT')) throw error;
    return undefined;
  } finally {
    bitmap?.close();
  }
}

function pngFilename(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'image.png';
  return /\.[^./\\]+$/.test(trimmed) ? trimmed.replace(/\.[^./\\]+$/, '.png') : `${trimmed}.png`;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(binary);
}

export async function readLocalImageFile(path: string): Promise<File> {
  const fallbackType = localImageMime(path);
  if (!fallbackType) throw new Error('IMAGE_MIME_MISMATCH');
  const preview = await invokePreviewLocalFile(path);
  if (typeof preview.size === 'number' && preview.size > IMAGE_LIMITS.maxSourceBytes) {
    throw new Error('IMAGE_SOURCE_LIMIT');
  }
  if (preview.truncated || preview.contentEncoding !== 'base64') throw new Error('IMAGE_INVALID');
  const bytes = Uint8Array.from(atob(preview.content), character => character.charCodeAt(0));
  const type = sniffImageMime(bytes) ?? sniffConvertibleRasterMime(bytes) ?? fallbackType;
  return new File([bytes], preview.name, { type });
}

export async function prepareImageFiles(
  files: readonly File[],
  isCurrent: () => boolean,
): Promise<AgentImageUpload[] | null> {
  if (files.some(file => file.size > IMAGE_LIMITS.maxSourceBytes)
    || files.reduce((sum, file) => sum + file.size, 0) > IMAGE_LIMITS.maxBatchBytes) {
    throw new Error('IMAGE_SOURCE_LIMIT');
  }
  const uploads: AgentImageUpload[] = [];
  let totalBytes = 0;
  for (const file of files) {
    let bytes = new Uint8Array(await file.arrayBuffer());
    if (!isCurrent()) return null;
    if (bytes.length === 0) throw new Error('IMAGE_INVALID');
    const declaredMime = normalizeDeclaredMime(file.type);
    let mediaType = sniffImageMime(bytes);
    let name = file.name;
    if (!mediaType) {
      const convertibleMime = sniffConvertibleRasterMime(bytes)
        ?? (CONVERTIBLE_RASTER_MIMES.has(declaredMime) ? declaredMime : undefined);
      if (convertibleMime) {
        const converted = await rasterizeToPng(bytes, convertibleMime, isCurrent);
        if (converted === null) return null;
        if (!converted) throw new Error('IMAGE_MIME_UNSUPPORTED');
        bytes = converted;
        mediaType = 'image/png';
        name = pngFilename(file.name);
      }
    }
    if (!mediaType) {
      mediaType = declaredMime || localImageMime(file.name) || '';
    }
    totalBytes += bytes.length;
    if (bytes.length > IMAGE_LIMITS.maxSourceBytes || totalBytes > IMAGE_LIMITS.maxBatchBytes) {
      throw new Error('IMAGE_SOURCE_LIMIT');
    }
    uploads.push({ mediaType, name, data: encodeBase64(bytes) });
  }
  return invokePrepareAgentImages(uploads);
}
