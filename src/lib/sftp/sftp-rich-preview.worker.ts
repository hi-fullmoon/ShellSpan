import {
  decodePreviewBase64,
  parseArchiveEntries,
  unzipBoundedOfficeParts,
} from './sftp-rich-preview';

interface RichPreviewWorkerRequest {
  kind: 'archive' | 'office';
  content: string | Uint8Array;
  extension: string;
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<RichPreviewWorkerRequest>) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
};

workerScope.onmessage = (event: MessageEvent<RichPreviewWorkerRequest>) => {
  const { kind, content, extension } = event.data;
  try {
    if (kind === 'archive') {
      workerScope.postMessage({ ok: true, value: parseArchiveEntries(content, extension) });
      return;
    }
    const bytes = content instanceof Uint8Array ? content : decodePreviewBase64(content);
    const parts = unzipBoundedOfficeParts(bytes, extension);
    const buffers = new Set<ArrayBuffer>();
    for (const part of Object.values(parts)) {
      if (part.buffer instanceof ArrayBuffer) {
        buffers.add(part.buffer);
      }
    }
    workerScope.postMessage({ ok: true, value: parts }, Array.from(buffers));
  } catch {
    workerScope.postMessage({ ok: false });
  }
};
