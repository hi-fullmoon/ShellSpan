import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clipboardImageFile,
  isImageFile,
  isLocalImagePath,
  prepareImageFiles,
  readLocalImageFile,
  sniffImageMime,
} from '../prepare-image-files';
import { IMAGE_ACCEPT } from '../document-import';
import { IMAGE_LIMITS } from '../vision-contract';

const mock = vi.hoisted(() => ({
  prepare: vi.fn(),
  preview: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokePrepareAgentImages: mock.prepare,
  invokePreviewLocalFile: mock.preview,
}));

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const TIFF_BYTES = new Uint8Array([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

function makeFile(bytes: Uint8Array, name: string, type: string): File {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return {
    name,
    type,
    size: bytes.byteLength,
    arrayBuffer: async () => buffer,
  } as File;
}

beforeEach(() => {
  mock.prepare.mockReset().mockImplementation(async uploads => uploads);
  mock.preview.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('prepare-image-files', () => {
  it('sniffs real PNG, JPEG, WebP, and GIF magic bytes', () => {
    expect(sniffImageMime(PNG_BYTES)).toBe('image/png');
    expect(sniffImageMime(JPEG_BYTES)).toBe('image/jpeg');
    expect(sniffImageMime(WEBP_BYTES)).toBe('image/webp');
    expect(sniffImageMime(GIF_BYTES)).toBe('image/gif');
    expect(sniffImageMime(TIFF_BYTES)).toBeUndefined();
    expect(sniffImageMime(SVG_BYTES)).toBeUndefined();
  });

  it('recognizes jfif and convertible raster image paths and files with empty MIME', () => {
    expect(isLocalImagePath('/tmp/photo.jfif')).toBe(true);
    expect(isLocalImagePath('/tmp/screenshot.tiff')).toBe(true);
    expect(isLocalImagePath('/tmp/image.bmp')).toBe(true);
    expect(isLocalImagePath('/tmp/photo.avif')).toBe(true);
    expect(isLocalImagePath('/tmp/iphone.heic')).toBe(true);
    expect(isLocalImagePath('/tmp/iphone.heif')).toBe(true);
    expect(isLocalImagePath('/tmp/notes.txt')).toBe(false);
    expect(isImageFile({ name: 'wechat.jpg', type: '' })).toBe(true);
    expect(isImageFile({ name: 'clipboard', type: ' Image/PNG ' })).toBe(true);
    expect(isImageFile({ name: 'readme.md', type: 'text/markdown' })).toBe(false);
    expect(IMAGE_ACCEPT).toContain('.jfif');
    expect(IMAGE_ACCEPT).toContain('.heic');
    expect(IMAGE_ACCEPT).toContain('image/avif');
  });

  it('preserves clipboard item MIME when getAsFile returns an extensionless typeless file', () => {
    const raw = new File([PNG_BYTES], 'image', { type: '' });
    const image = clipboardImageFile({
      kind: 'file',
      type: 'image/png',
      getAsFile: () => raw,
    });
    expect(image).not.toBeNull();
    expect(image?.type).toBe('image/png');
    expect(isImageFile(image!)).toBe(true);

    const text = clipboardImageFile({
      kind: 'file',
      type: 'text/plain',
      getAsFile: () => new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    });
    expect(text).toBeNull();
  });

  it('overrides mismatched extension/declared MIME using actual image bytes', async () => {
    const wechatWebpNamedJpg = makeFile(WEBP_BYTES, 'wechat_image.jpg', 'image/jpeg');
    const emptyTypePng = makeFile(PNG_BYTES, 'pasted.png', '');

    await prepareImageFiles([wechatWebpNamedJpg, emptyTypePng], () => true);

    expect(mock.prepare).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'wechat_image.jpg', mediaType: 'image/webp' }),
      expect.objectContaining({ name: 'pasted.png', mediaType: 'image/png' }),
    ]);
  });

  it('reports IMAGE_SOURCE_LIMIT for oversized local files even when preview is truncated', async () => {
    mock.preview.mockResolvedValue({
      name: 'retina.png',
      size: IMAGE_LIMITS.maxSourceBytes + 1,
      content: '',
      contentEncoding: 'none',
      truncated: true,
    });

    await expect(readLocalImageFile('/Users/test/retina.png')).rejects.toThrow('IMAGE_SOURCE_LIMIT');
  });

  it('sniffs actual MIME when reading a misnamed local image file', async () => {
    let binary = '';
    for (const byte of PNG_BYTES) binary += String.fromCharCode(byte);
    mock.preview.mockResolvedValue({
      name: 'wechat.jpg',
      size: PNG_BYTES.byteLength,
      content: btoa(binary),
      contentEncoding: 'base64',
      truncated: false,
    });

    const file = await readLocalImageFile('/Users/test/wechat.jpg');
    expect(file.type).toBe('image/png');
    expect(file.name).toBe('wechat.jpg');
  });

  it('converts browser-decodable raster formats like TIFF to PNG while never rasterizing SVG', async () => {
    const close = vi.fn();
    const createImageBitmapMock = vi.fn().mockResolvedValue({ width: 120, height: 80, close });
    vi.stubGlobal('createImageBitmap', createImageBitmapMock);
    const drawImage = vi.fn();
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      if (tagName === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage }),
          toBlob: (cb: (blob: Blob | null) => void) => cb({
            arrayBuffer: async () => PNG_BYTES.buffer.slice(0) as ArrayBuffer,
          } as Blob),
        } as unknown as HTMLCanvasElement;
      }
      return originalCreateElement(tagName);
    }) as typeof document.createElement);

    const tiffFile = makeFile(TIFF_BYTES, 'clipboard.tiff', 'image/tiff');
    await prepareImageFiles([tiffFile], () => true);

    expect(createImageBitmapMock).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(mock.prepare).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'clipboard.png', mediaType: 'image/png' }),
    ]);

    createImageBitmapMock.mockClear();
    mock.prepare.mockClear();

    const svgFile = makeFile(SVG_BYTES, 'icon.svg', 'image/svg+xml');
    await prepareImageFiles([svgFile], () => true);
    expect(createImageBitmapMock).not.toHaveBeenCalled();
    expect(mock.prepare).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'icon.svg', mediaType: 'image/svg+xml' }),
    ]);

    const animatedAvif = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73,
    ]);
    await expect(
      prepareImageFiles([makeFile(animatedAvif, 'loop.avif', 'image/avif')], () => true),
    ).rejects.toThrow('IMAGE_ANIMATION_UNSUPPORTED');

    // mif1 major brand with compatible brand 'avis' must still be rejected as animated.
    const mif1AnimatedAvif = new Uint8Array([
      0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, // size=28, 'ftyp'
      0x6d, 0x69, 0x66, 0x31, 0x00, 0x00, 0x00, 0x00, // 'mif1', minor=0
      0x6d, 0x69, 0x61, 0x66, 0x61, 0x76, 0x69, 0x66, // 'miaf', 'avif'
      0x61, 0x76, 0x69, 0x73, // 'avis'
    ]);
    await expect(
      prepareImageFiles([makeFile(mif1AnimatedAvif, 'anim.avif', '')], () => true),
    ).rejects.toThrow('IMAGE_ANIMATION_UNSUPPORTED');

    // mif1 major brand with compatible brand 'avif' should decode as image/avif (not image/heic).
    createImageBitmapMock.mockClear();
    mock.prepare.mockClear();
    const mif1StaticAvif = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // size=24, 'ftyp'
      0x6d, 0x69, 0x66, 0x31, 0x00, 0x00, 0x00, 0x00, // 'mif1', minor=0
      0x6d, 0x69, 0x61, 0x66, 0x61, 0x76, 0x69, 0x66, // 'miaf', 'avif'
    ]);
    await prepareImageFiles([makeFile(mif1StaticAvif, 'photo.avif', '')], () => true);
    expect(createImageBitmapMock).toHaveBeenCalledOnce();
    expect((createImageBitmapMock.mock.calls[0]?.[0] as Blob).type).toBe('image/avif');
    expect(mock.prepare).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'photo.png', mediaType: 'image/png' }),
    ]);
  });

  it('reports IMAGE_SOURCE_LIMIT when rasterized PNG exceeds maxSourceBytes and fails fast when decode fails', async () => {
    const close = vi.fn();
    const createImageBitmapMock = vi.fn().mockResolvedValue({ width: 120, height: 80, close });
    vi.stubGlobal('createImageBitmap', createImageBitmapMock);
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      if (tagName === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage: vi.fn() }),
          toBlob: (cb: (blob: Blob | null) => void) => cb({
            arrayBuffer: async () => new ArrayBuffer(IMAGE_LIMITS.maxSourceBytes + 1),
          } as Blob),
        } as unknown as HTMLCanvasElement;
      }
      return originalCreateElement(tagName);
    }) as typeof document.createElement);

    await expect(
      prepareImageFiles([makeFile(TIFF_BYTES, 'huge.tiff', 'image/tiff')], () => true),
    ).rejects.toThrow('IMAGE_SOURCE_LIMIT');
    expect(mock.prepare).not.toHaveBeenCalled();

    createImageBitmapMock.mockRejectedValueOnce(new Error('unsupported codec'));
    await expect(
      prepareImageFiles([makeFile(TIFF_BYTES, 'unsupported.tiff', 'image/tiff')], () => true),
    ).rejects.toThrow('IMAGE_MIME_UNSUPPORTED');
    expect(mock.prepare).not.toHaveBeenCalled();
  });
});
