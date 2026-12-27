import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SftpPreviewDialog } from '../sftp-preview-dialog';
import type { ReadRemoteFileResponse } from '@/types';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, values?: Record<string, string | number>) =>
      key === 'sftp.preview.lineCount' ? `${values?.count} lines` : key,
  }),
}));

const response = (overrides: Partial<ReadRemoteFileResponse> = {}): ReadRemoteFileResponse => ({
  path: '/srv/readme.txt',
  name: 'readme.txt',
  content: 'first\nsecond',
  size: 12,
  isText: true,
  contentEncoding: 'utf8',
  truncated: false,
  ...overrides,
});

const toBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const getPreviewSourceText = (): string => {
  const pre = document.querySelector('pre');
  if (pre) return pre.textContent ?? '';
  return Array.from(document.querySelectorAll('[data-slot="sftp-preview-line-numbers"] code'))
    .map((node) => node.textContent ?? '')
    .join('\n');
};

describe('SftpPreviewDialog', () => {
  it('confirms text copying inside the toolbar and resets for another file', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const { rerender } = render(<SftpPreviewDialog open content={response()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.copyContent' }));
    const copied = await screen.findByRole('button', { name: 'common.copied' });
    expect(copied.querySelector('.lucide-check')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('first\nsecond');
    rerender(<SftpPreviewDialog open content={response({ content: 'another file' })} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'sftp.preview.copyContent' })).toBeVisible());
    expect(screen.queryByRole('button', { name: 'common.copied' })).not.toBeInTheDocument();
  });

  it('opens immediately with a loading state before remote content arrives', () => {
    const { rerender } = render(
      <SftpPreviewDialog
        open
        target={{ path: '/srv/slow-video.mp4', name: 'slow-video.mp4', size: 4096 }}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('slow-video.mp4')).toBeInTheDocument();
    expect(screen.getByText('/srv/slow-video.mp4')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('sftp.preview.loading');
    expect(screen.getByText('4.0 KB')).toBeInTheDocument();
    expect(screen.queryByRole('video')).not.toBeInTheDocument();

    rerender(
      <SftpPreviewDialog
        open
        target={{ path: '/srv/uid', name: 'uid', size: 2 }}
        onClose={vi.fn()}
      />,
    );
    const metadata = document.querySelector('[data-slot="dialog-header"] [data-slot="sftp-preview-metadata"]');
    expect(metadata).toHaveTextContent('2 B');
    expect(metadata).not.toHaveTextContent('sftp.preview.loading');
    expect(metadata?.querySelector('[data-slot="badge"]')).toBeNull();
  });

  it('keeps file metadata in the header and line count in the preview toolbar', () => {
    render(
      <SftpPreviewDialog
        open
        content={response()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('readme.txt')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'readme.txt' })).toHaveAccessibleDescription('/srv/readme.txt');
    expect(screen.getByText('2 lines')).toBeInTheDocument();
    expect(getPreviewSourceText()).toMatch(/first\s+second/);
    expect(Array.from(document.querySelectorAll('[data-slot="sftp-preview-line-number"]')).map((node) => node.textContent)).toEqual(['1', '2']);
    const metadata = document.querySelector('[data-slot="dialog-header"] [data-slot="sftp-preview-metadata"]');
    const typeBadge = metadata?.querySelector('[data-variant="secondary"]');
    expect(typeBadge).toHaveTextContent(/^TXT$/);
    expect(typeBadge).not.toHaveAttribute('title');
    expect(metadata).toContainElement(screen.getByText('12 B'));
    expect(typeBadge).not.toContainElement(screen.getByText('12 B'));
    const toolbar = document.querySelector('[data-slot="sftp-preview-surface"] [data-slot="sftp-preview-toolbar"]');
    expect(toolbar).toHaveTextContent('2 lines');
    expect(screen.queryByText('sftp.preview.kind.text')).not.toBeInTheDocument();
  });

  it('renders Markdown as a document with a source view', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({ name: 'guide.md', path: '/srv/guide.md', content: '# Deploy guide\n\nReady.' })}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Deploy guide' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'sftp.preview.view.preview' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'sftp.preview.view.source' })).toBeInTheDocument();
  });

  it('renders CSV files as a table', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({ name: 'hosts.csv', path: '/srv/hosts.csv', content: 'host,port\nweb-01,22\ndb-01,5432' })}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('columnheader', { name: 'host' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'port' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'web-01' })).toBeInTheDocument();
  });

  it('shows the original JSON source immediately without table or view tabs', () => {
    const path = resolve(process.cwd(), 'src/lib/ai/retry-policy.json');
    const source = readFileSync(path, 'utf8');
    render(
      <SftpPreviewDialog
        open
        content={{
          path,
          name: 'retry-policy.json',
          content: source,
          size: Buffer.byteLength(source),
          isText: true,
          contentEncoding: 'utf8',
          truncated: false,
        }}
        onClose={() => {}}
      />,
    );

    expect(getPreviewSourceText()).toBe(source);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="sftp-preview-metadata"]')).toHaveTextContent('JSON');
    expect(screen.getByRole('button', { name: 'sftp.preview.copyContent' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.toggleWrap' }));
    expect(document.querySelector('[data-slot="sftp-preview-line-numbers"] code')).toHaveClass('whitespace-pre-wrap');
    expect(getPreviewSourceText()).toBe(source);
  });

  it('labels readable files without an extension by their preview kind', () => {
    const path = resolve(process.cwd(), 'LICENSE');
    const source = readFileSync(path, 'utf8');
    render(
      <SftpPreviewDialog
        open
        content={{ path, name: 'LICENSE', content: source, size: Buffer.byteLength(source), isText: true, contentEncoding: 'utf8', truncated: false }}
        onClose={() => {}}
      />,
    );

    expect(document.querySelector('[data-slot="sftp-preview-metadata"]')).toHaveTextContent('sftp.preview.kind.text');
    expect(screen.queryByText('sftp.preview.kind.unavailable')).not.toBeInTheDocument();
    expect(getPreviewSourceText()).toBe(source);
  });

  it('renders a ZIP archive as a file listing', () => {
    const archive = zipSync({ 'logs/app.log': strToU8('ok') });
    render(
      <SftpPreviewDialog
        open
        content={response({
          name: 'bundle.zip',
          path: '/srv/bundle.zip',
          content: toBase64(archive),
          size: archive.length,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('logs/app.log')).toBeInTheDocument();
    expect(screen.queryByText('sftp.preview.archiveTitle')).not.toBeInTheDocument();
  });

  it('renders extracted legacy DOC text as a document instead of hexadecimal data', async () => {
    render(
      <SftpPreviewDialog
        open
        content={response({
          name: 'overtime.doc',
          path: '/srv/overtime.doc',
          content: 'Overtime request\nName\tAda\nApproved',
          size: 50 * 1024,
          isText: true,
          contentEncoding: 'utf8',
        })}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByRole('heading', { name: 'Overtime request' })).toBeInTheDocument();
    expect(await screen.findByText((_content, element) => element?.textContent === 'Name\tAda')).toHaveClass('whitespace-pre-wrap');
    expect(screen.queryByText('sftp.preview.binaryTitle')).not.toBeInTheDocument();
  });

  it('renders image data with the correct MIME type', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/photo.png',
          name: 'photo.png',
          content: 'iVBORw0KGgo=',
          size: 8,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('img', { name: 'photo.png' })).toHaveAttribute(
      'src',
      'data:image/png;base64,iVBORw0KGgo=',
    );
    expect(screen.getByText('PNG')).toBeInTheDocument();
    const metadata = document.querySelector('[data-slot="sftp-preview-metadata"]');
    expect(metadata).toContainElement(screen.getByText('8 B'));
    expect(metadata?.querySelector('[data-variant="secondary"]')).toHaveTextContent(/^PNG$/);
    expect(screen.queryByText('sftp.preview.kind.image')).not.toBeInTheDocument();
  });

  it('renders PDF previews in a sandboxed canvas viewer without an iframe', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/manual.pdf',
          name: 'manual.pdf',
          content: 'JVBERi0xLjQ=',
          size: 8,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    expect(document.querySelector('iframe')).toBeNull();
    const viewer = document.querySelector('[data-slot="sftp-pdf-preview"]');
    expect(viewer).not.toBeNull();
    expect(viewer).toHaveAttribute('aria-label', 'manual.pdf');
    expect(viewer).toHaveClass('min-h-0', 'w-full', 'flex-1');
    expect(viewer?.parentElement).toHaveClass('min-h-0', 'flex-1', 'overflow-hidden');
    const metadata = document.querySelector('[data-slot="sftp-preview-metadata"]');
    expect(metadata).toContainElement(screen.getByText('8 B'));
    expect(metadata?.querySelector('[data-variant="secondary"]')).toHaveTextContent(/^PDF$/);
    expect(screen.queryByText('sftp.preview.kind.pdf')).not.toBeInTheDocument();
  });

  it('rejects disguised files with a .pdf extension lacking the PDF header', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/fake.pdf',
          name: 'fake.pdf',
          content: btoa('<html><script>alert(1)</script></html>'),
          size: 38,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    expect(document.querySelector('iframe')).toBeNull();
    expect(screen.getByText('sftp.preview.mediaUnavailableTitle')).toBeInTheDocument();
  });

  it('falls back to the unavailable notice when PDF worker initialization throws', () => {
    const originalWorker = globalThis.Worker;
    class FailingWorker {
      constructor() {
        throw new Error('worker blocked');
      }
    }
    vi.stubGlobal('Worker', FailingWorker);
    try {
      render(
        <SftpPreviewDialog
          open
          content={response({
            path: '/srv/manual.pdf',
            name: 'manual.pdf',
            content: 'JVBERi0xLjQ=',
            size: 8,
            isText: false,
            contentEncoding: 'base64',
          })}
          onClose={vi.fn()}
        />,
      );

      expect(document.querySelector('iframe')).toBeNull();
      expect(screen.getByText('sftp.preview.mediaUnavailableTitle')).toBeInTheDocument();
    } finally {
      vi.stubGlobal('Worker', originalWorker);
    }
  });

  it('renders UTF-8 SVG content as an encoded image source', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/icon.svg',
          name: 'icon.svg',
          content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
          size: 48,
          isText: true,
          contentEncoding: 'utf8',
        })}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('img', { name: 'icon.svg' }).getAttribute('src')).toMatch(
      /^data:image\/svg\+xml;charset=utf-8,/,
    );
  });

  it('shows a useful state for oversized files', () => {
    const openFile = vi.fn().mockResolvedValue(undefined);
    const saveAs = vi.fn().mockResolvedValue(undefined);
    render(
      <SftpPreviewDialog
        open
        content={response({
          name: 'large.mp4',
          path: '/srv/large.mp4',
          content: '',
          size: 20 * 1024 * 1024,
          isText: false,
          contentEncoding: 'none',
          truncated: true,
        })}
        onClose={vi.fn()}
        fileActions={{
          isRemote: true,
          open: openFile,
          getDefaultApplicationIcon: vi.fn().mockResolvedValue(null),
          listApplications: vi.fn().mockResolvedValue([]),
          reveal: vi.fn().mockResolvedValue(undefined),
          saveAs,
        }}
      />,
    );

    expect(screen.getByText('sftp.preview.tooLargeTitle')).toBeInTheDocument();
    expect(screen.queryByRole('video')).not.toBeInTheDocument();
    const openExternallyButton = screen.getByRole('button', { name: 'sftp.preview.openExternally' });
    const saveAsButton = screen.getByRole('button', { name: 'sftp.preview.saveAs' });
    expect(openExternallyButton.querySelector('svg')).toBeNull();
    expect(saveAsButton.querySelector('svg')).toBeNull();
    expect(openExternallyButton).toHaveAttribute('data-variant', 'default');
    expect(saveAsButton).toHaveAttribute('data-variant', 'soft');
    fireEvent.click(openExternallyButton);
    expect(openFile).toHaveBeenCalledWith({ path: '/srv/large.mp4', name: 'large.mp4', size: 20 * 1024 * 1024 });
    fireEvent.click(saveAsButton);
    expect(saveAs).toHaveBeenCalledWith({ path: '/srv/large.mp4', name: 'large.mp4', size: 20 * 1024 * 1024 });
  });

  it('renders non-UTF-8 text-like files in the binary inspector', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({
          name: 'legacy.txt',
          content: btoa('\0ABC'),
          size: 4,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    const table = screen.getByRole('table', { name: 'sftp.preview.binaryTitle' });
    expect(table).toHaveAccessibleDescription('sftp.preview.hexDescription');
    expect(screen.getAllByRole('columnheader').map(cell => cell.textContent)).toEqual([
      'sftp.preview.hex.offset', 'sftp.preview.hex.bytes', 'sftp.preview.hex.ascii',
    ]);
    expect(screen.getAllByRole('cell').map(cell => cell.textContent)).toEqual(['00000000', '00 41 42 43', '.ABC']);
  });

  it('labels truncated text as a partial preview', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({ truncated: true, size: 512 * 1024 })}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('sftp.preview.partial')).toBeInTheDocument();
    expect(getPreviewSourceText()).toMatch(/first\s+second/);
  });

  it('changes the image layout size instead of applying a transform when zooming', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/photo.png',
          name: 'photo.png',
          content: 'iVBORw0KGgo=',
          size: 8,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    const image = screen.getByRole('img', { name: 'photo.png' });
    Object.defineProperties(image, {
      clientWidth: { configurable: true, value: 400 },
      clientHeight: { configurable: true, value: 300 },
    });
    fireEvent.load(image);
    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.zoomIn' }));
    expect(image).toHaveStyle({ width: '500px', height: '375px' });
    expect(image.style.transform).toBe('');
  });

  it('reserves the canvas padding when fitting an image at 100%', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/large-photo.png',
          name: 'large-photo.png',
          content: 'iVBORw0KGgo=',
          size: 8,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    const image = screen.getByRole('img', { name: 'large-photo.png' });
    const viewport = document.querySelector('[data-slot="scroll-area-viewport"]');
    expect(viewport).not.toBeNull();
    Object.defineProperties(viewport, {
      clientWidth: { configurable: true, value: 600 },
      clientHeight: { configurable: true, value: 432 },
    });
    Object.defineProperties(image, {
      naturalWidth: { configurable: true, value: 1000 },
      naturalHeight: { configurable: true, value: 800 },
    });

    fireEvent.load(image);

    expect(image.closest('[data-slot="sftp-preview-image-frame"]')?.parentElement).toHaveClass('px-4', 'pt-2', 'pb-4');
    expect(image).toHaveStyle({ width: '510px', height: '408px' });
    expect(document.querySelector('[data-slot="sftp-preview-image-dimensions"]')).toHaveTextContent('1000 × 800');
  });

  it('uses a revocable Blob object URL for audio previews and revokes it on unmount', () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:audio-preview');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      const { unmount } = render(
        <SftpPreviewDialog
          open
          content={response({
            path: '/srv/clip.mp3',
            name: 'clip.mp3',
            content: 'SUQzAwAAAA==',
            size: 8,
            isText: false,
            contentEncoding: 'base64',
          })}
          onClose={vi.fn()}
        />,
      );

      const audio = document.querySelector('audio');
      expect(audio).toHaveAttribute('src', 'blob:audio-preview');
      expect(createObjectURL).toHaveBeenCalledTimes(1);

      unmount();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:audio-preview');
    } finally {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
    }
  });

  it('shows MediaUnavailable cleanly when blob-backed media has malformed base64', () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unused');
    try {
      render(
        <SftpPreviewDialog
          open
          content={response({
            path: '/srv/corrupt.pdf',
            name: 'corrupt.pdf',
            content: '!!!not-valid-base64!!!',
            size: 16,
            isText: false,
            contentEncoding: 'base64',
          })}
          onClose={vi.fn()}
        />,
      );

      expect(screen.getByText('sftp.preview.mediaUnavailableTitle')).toBeInTheDocument();
      expect(createObjectURL).not.toHaveBeenCalled();
    } finally {
      createObjectURL.mockRestore();
    }
  });

  it('supports previous/next file navigation buttons and arrow keys', () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/b.txt', name: 'b.txt', content: 'hello' })}
        onClose={vi.fn()}
        navigation={{
          index: 1,
          total: 3,
          hasPrevious: true,
          hasNext: true,
          onPrevious,
          onNext,
        }}
      />,
    );

    expect(screen.getByText('2/3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.previousFile' }));
    expect(onPrevious).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: 'ArrowRight' });
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('supports toggling line numbers and finding matches in text previews', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/app.log', name: 'app.log', content: 'alpha\nbeta alpha\ngamma' })}
        onClose={vi.fn()}
      />,
    );

    const lineNumbersButton = screen.getByRole('button', { name: 'sftp.preview.toggleLineNumbers' });
    expect(lineNumbersButton).toHaveAttribute('aria-pressed', 'true');
    const lineNumbers = Array.from(document.querySelectorAll('[data-slot="sftp-preview-line-number"]')).map((node) => node.textContent);
    expect(lineNumbers).toEqual(['1', '2', '3']);

    fireEvent.click(lineNumbersButton);
    expect(lineNumbersButton).toHaveAttribute('aria-pressed', 'false');
    expect(document.querySelectorAll('[data-slot="sftp-preview-line-number"]')).toHaveLength(0);

    fireEvent.click(lineNumbersButton);
    expect(lineNumbersButton).toHaveAttribute('aria-pressed', 'true');
    expect(Array.from(document.querySelectorAll('[data-slot="sftp-preview-line-number"]')).map((node) => node.textContent)).toEqual(['1', '2', '3']);

    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.findInFile' }));
    const searchInput = screen.getByRole('searchbox', { name: 'sftp.preview.findInFile' });
    fireEvent.change(searchInput, { target: { value: 'alpha' } });

    expect(document.querySelector('[data-slot="sftp-preview-find-count"]')).toHaveTextContent('1/2');
    expect(document.querySelectorAll('mark[data-preview-match]')).toHaveLength(2);
    const findBar = document.querySelector('[data-slot="sftp-preview-find-bar"]');
    const inputGroup = findBar?.querySelector('[data-slot="input-group"]');
    const prevButton = screen.getByRole('button', { name: 'sftp.preview.previousMatch' });
    const nextButton = screen.getByRole('button', { name: 'sftp.preview.nextMatch' });
    expect(findBar).toHaveClass('absolute');
    expect(inputGroup).toHaveClass('h-6');
    expect(inputGroup?.querySelector('svg')).toBeNull();
    expect(searchInput).toHaveClass('h-6', 'px-2');
    expect(prevButton).toHaveClass('size-6');
    expect(nextButton).toHaveClass('size-6');

    fireEvent.click(nextButton);
    expect(document.querySelector('[data-slot="sftp-preview-find-count"]')).toHaveTextContent('2/2');

    // Case-sensitive search toggle
    fireEvent.change(searchInput, { target: { value: 'Alpha' } });
    expect(document.querySelector('[data-slot="sftp-preview-find-count"]')).toHaveTextContent('1/2');
    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.matchCase' }));
    expect(document.querySelector('[data-slot="sftp-preview-find-count"]')).toHaveTextContent('sftp.preview.noMatches');
    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.matchCase' }));

    fireEvent.change(searchInput, { target: { value: 'beta alpha' } });
    expect(document.querySelector('[data-slot="sftp-preview-find-count"]')).toHaveTextContent('1/1');

    // Line numbers and open find bar remain active when line wrap is toggled on
    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.toggleWrap' }));
    const wrappedLineNumbers = Array.from(document.querySelectorAll('[data-slot="sftp-preview-line-number"]')).map((node) => node.textContent);
    expect(wrappedLineNumbers).toEqual(['1', '2', '3']);
    expect(document.querySelector('[data-slot="sftp-preview-find-bar"]')).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'sftp.preview.findInFile' })).toHaveValue('beta alpha');
    expect(document.querySelector('[data-slot="sftp-preview-find-count"]')).toHaveTextContent('1/1');
  });

  it('does not leak closed-session content on reopen or stale header metadata while switching files', () => {
    const { rerender } = render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/huge.log', name: 'huge.log', content: 'old secret line', size: 20_000_000, truncated: true })}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('old secret line')).toBeInTheDocument();
    expect(document.querySelector('[data-preview-partial="true"]')).toBeInTheDocument();

    // Switching within the same open session keeps Header metadata matched to the new target.
    rerender(
      <SftpPreviewDialog
        open
        target={{ path: '/srv/small.txt', name: 'small.txt', size: 12 }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('small.txt')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="sftp-preview-file-size"]')).toHaveTextContent('12 B');
    expect(document.querySelector('[data-preview-partial="true"]')).toBeNull();

    // Closing and reopening on a loading target must immediately show loading, never old content.
    rerender(<SftpPreviewDialog open={false} onClose={vi.fn()} />);
    rerender(
      <SftpPreviewDialog
        open
        target={{ path: '/srv/next.txt', name: 'next.txt', size: 42 }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('sftp.preview.loading');
    expect(screen.queryByText('old secret line')).not.toBeInTheDocument();
  });

  it('preserves line wrap and line numbers across file switches and supports dialog maximize', () => {
    const { rerender } = render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/a.ts', name: 'a.ts', content: 'const a = 1;\nconst b = 2;' })}
        onClose={vi.fn()}
      />,
    );

    expect(document.querySelector('[data-slot="sftp-preview-language"]')).toHaveTextContent('TypeScript');
    expect(screen.getByRole('button', { name: 'sftp.preview.toggleLineNumbers' })).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelectorAll('[data-slot="sftp-preview-line-number"]')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.toggleLineNumbers' }));
    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.toggleWrap' }));
    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.maximize' }));
    expect(screen.getByRole('dialog')).toHaveAttribute('data-maximized', 'true');

    rerender(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/b.ts', name: 'b.ts', content: 'export const c = 3;\nexport const d = 4;\n' })}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'sftp.preview.toggleLineNumbers' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'sftp.preview.toggleWrap' })).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelectorAll('[data-slot="sftp-preview-line-number"]')).toHaveLength(0);
    expect(screen.getByRole('dialog')).toHaveAttribute('data-maximized', 'true');

    rerender(<SftpPreviewDialog open={false} onClose={vi.fn()} />);
    rerender(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/b.ts', name: 'b.ts', content: 'export const c = 3;\nexport const d = 4;\n' })}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'sftp.preview.toggleLineNumbers' })).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelectorAll('[data-slot="sftp-preview-line-number"]')).toHaveLength(3);
  });

  it('shows a focused error state with retry and omits loading badge for extensionless targets', () => {
    const onRetry = vi.fn();
    const openFile = vi.fn().mockResolvedValue(undefined);
    const saveAs = vi.fn().mockResolvedValue(undefined);
    render(
      <SftpPreviewDialog
        open
        target={{ path: '/srv/uid', name: 'uid', size: 2 }}
        error="Permission denied"
        onClose={vi.fn()}
        onRetry={onRetry}
        fileActions={{
          isRemote: true,
          open: openFile,
          getDefaultApplicationIcon: vi.fn().mockResolvedValue(null),
          listApplications: vi.fn().mockResolvedValue([]),
          reveal: vi.fn().mockResolvedValue(undefined),
          saveAs,
        }}
      />,
    );

    const notice = screen.getByRole('alert');
    expect(notice).toHaveAttribute('data-variant', 'error');
    expect(notice).toHaveTextContent('sftp.preview.loadFailedTitle');
    expect(notice).toHaveTextContent('Permission denied');
    expect(notice.querySelector('[data-slot="empty-state"]')).toHaveClass('min-w-0', 'max-w-full');
    const retryButton = screen.getByRole('button', { name: 'common.retry' });
    expect(retryButton.querySelector('svg')).toBeNull();
    expect(retryButton).toHaveAttribute('data-variant', 'default');
    expect(screen.queryByRole('button', { name: 'sftp.preview.openExternally' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'sftp.preview.saveAs' })).not.toBeInTheDocument();
    const metadata = document.querySelector('[data-slot="dialog-header"] [data-slot="sftp-preview-metadata"]');
    expect(metadata).toHaveTextContent('2 B');
    expect(metadata).not.toHaveTextContent('sftp.preview.loading');
    expect(metadata?.querySelector('[data-slot="badge"]')).toBeNull();
    fireEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('toggles formatted view for minified JSON files', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/config.json', name: 'config.json', content: '{"host":"srv","port":22}' })}
        onClose={vi.fn()}
      />,
    );

    const formatButton = screen.getByRole('button', { name: 'sftp.preview.formatJson' });
    expect(formatButton).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('1 lines')).toBeInTheDocument();

    fireEvent.click(formatButton);
    expect(formatButton).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('4 lines')).toBeInTheDocument();
  });

  it('filters ZIP archive entries via the archive toolbar search input', () => {
    const archive = zipSync({
      'README.md': strToU8('# Hello'),
      'src/index.ts': strToU8('export const ok = true;'),
    });
    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/bundle.zip',
          name: 'bundle.zip',
          content: toBase64(archive),
          size: archive.length,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('cell', { name: 'README.md' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'src/index.ts' })).toBeInTheDocument();

    const filterInput = screen.getByRole('searchbox', { name: 'sftp.preview.archive.filterPlaceholder' });
    fireEvent.change(filterInput, { target: { value: 'index' } });
    expect(screen.queryByRole('cell', { name: 'README.md' })).not.toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'src/index.ts' })).toBeInTheDocument();
  });

  it('supports image checkerboard toggle, rotation, and 1:1 actual size toggle', () => {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/logo.png',
          name: 'logo.png',
          content: pngBase64,
          size: 68,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    const checkerboardBtn = screen.getByRole('button', { name: 'sftp.preview.image.toggleCheckerboard' });
    fireEvent.click(checkerboardBtn);
    expect(checkerboardBtn).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelector('[data-slot="sftp-preview-image-frame"]')).toHaveClass('sftp-preview-checkerboard');

    fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.image.rotate' }));
    expect(screen.getByRole('img', { name: 'logo.png' })).toHaveStyle({ transform: 'rotate(90deg)' });
    expect(screen.getByRole('button', { name: 'sftp.preview.resetZoom' })).toBeEnabled();
  });

  it('does not hijack ArrowLeft/ArrowRight navigation when focus is on preview tabs', () => {
    const onNext = vi.fn();
    render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/README.md', name: 'README.md', content: '# Title' })}
        onClose={vi.fn()}
        navigation={{
          index: 0,
          total: 2,
          hasPrevious: false,
          hasNext: true,
          onPrevious: vi.fn(),
          onNext,
        }}
      />,
    );

    const sourceTab = screen.getByRole('tab', { name: 'sftp.preview.view.source' });
    sourceTab.focus();
    fireEvent.keyDown(sourceTab, { key: 'ArrowRight' });
    expect(onNext).not.toHaveBeenCalled();
  });

  it('uses compact toolbar height and icon-xs buttons in text, image, and markdown previews', () => {
    const { rerender } = render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/todos.json', name: 'todos.json', content: '{"a":1}' })}
        onClose={vi.fn()}
      />,
    );

    const textToolbarRow = document.querySelector('[data-slot="sftp-preview-toolbar"] > div');
    expect(textToolbarRow).toHaveClass('min-h-8');
    for (const label of [
      'sftp.preview.formatJson',
      'sftp.preview.findInFile',
      'sftp.preview.toggleLineNumbers',
      'sftp.preview.toggleWrap',
      'sftp.preview.copyContent',
    ]) {
      expect(screen.getByRole('button', { name: label })).toHaveClass('size-6');
    }

    rerender(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/photo.png',
          name: 'photo.png',
          content: 'iVBORw0KGgo=',
          size: 8,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    const imageToolbarRow = document.querySelector('[data-slot="sftp-preview-toolbar"] > div');
    expect(imageToolbarRow).toHaveClass('min-h-8');
    for (const label of ['sftp.preview.zoomOut', 'sftp.preview.zoomIn', 'sftp.preview.resetZoom']) {
      expect(screen.getByRole('button', { name: label })).toHaveClass('size-6');
    }

    rerender(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/README.md', name: 'README.md', content: '# Title' })}
        onClose={vi.fn()}
      />,
    );

    const markdownToolbarRow = document.querySelector('[data-slot="sftp-preview-toolbar"] > div');
    expect(markdownToolbarRow).toHaveClass('min-h-9');
    expect(screen.getByRole('button', { name: 'sftp.preview.copyContent' })).toHaveClass('size-6');
  });

  it('aligns toolbar and code horizontal padding with header and applies active fill to toggle buttons', () => {
    const { rerender } = render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/todos.json', name: 'todos.json', content: '{"a":1}' })}
        onClose={vi.fn()}
      />,
    );

    const toolbarRow = document.querySelector('[data-slot="sftp-preview-toolbar"] > div');
    expect(toolbarRow).toHaveClass('px-3');
    expect(toolbarRow).not.toHaveClass('px-4', '@min-xl/preview:px-6');
    expect(document.querySelector('[data-slot="sftp-preview-line-numbers"] code')).toHaveClass('px-3');

    const lineNumbersButton = screen.getByRole('button', { name: 'sftp.preview.toggleLineNumbers' });
    const wrapButton = screen.getByRole('button', { name: 'sftp.preview.toggleWrap' });
    const formatButton = screen.getByRole('button', { name: 'sftp.preview.formatJson' });
    const findButton = screen.getByRole('button', { name: 'sftp.preview.findInFile' });

    expect(lineNumbersButton).toHaveAttribute('aria-pressed', 'true');
    expect(lineNumbersButton).toHaveClass('bg-primary/12', 'text-primary');
    for (const button of [wrapButton, formatButton, findButton]) {
      expect(button).toHaveAttribute('aria-pressed', 'false');
      expect(button).not.toHaveClass('bg-primary/12');
    }

    fireEvent.click(lineNumbersButton);
    expect(lineNumbersButton).toHaveAttribute('aria-pressed', 'false');
    expect(lineNumbersButton).not.toHaveClass('bg-primary/12');
    expect(document.querySelector('pre')).toHaveClass('px-3');

    fireEvent.click(lineNumbersButton);
    fireEvent.click(wrapButton);
    fireEvent.click(formatButton);
    fireEvent.click(findButton);

    for (const button of [lineNumbersButton, wrapButton, formatButton, findButton]) {
      expect(button).toHaveAttribute('aria-pressed', 'true');
      expect(button).toHaveClass('bg-primary/12', 'text-primary');
    }

    expect(document.querySelector('[data-slot="sftp-preview-find-bar"]')).toHaveClass('right-3');
    expect(document.querySelector('[data-slot="sftp-preview-line-numbers"] code')).toHaveClass('px-3');

    rerender(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/logo.png',
          name: 'logo.png',
          content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          size: 68,
          isText: false,
          contentEncoding: 'base64',
        })}
        onClose={vi.fn()}
      />,
    );

    const checkerboardButton = screen.getByRole('button', { name: 'sftp.preview.image.toggleCheckerboard' });
    expect(checkerboardButton).not.toHaveClass('bg-primary/12');
    fireEvent.click(checkerboardButton);
    expect(checkerboardButton).toHaveAttribute('aria-pressed', 'true');
    expect(checkerboardButton).toHaveClass('bg-primary/12', 'text-primary');
  });

  it('uses default-width scrollbars with extended minimum thumb length in text previews', async () => {
    render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/pnpm-lock.yaml', name: 'pnpm-lock.yaml', content: 'a: 1\nb: 2' })}
        onClose={vi.fn()}
      />,
    );

    const scrollArea = document.querySelector('[data-slot="sftp-preview-surface"] [data-slot="scroll-area"]');
    const viewport = scrollArea?.querySelector('[data-slot="scroll-area-viewport"]');
    expect(viewport).not.toBeNull();
    Object.defineProperties(viewport!, {
      clientHeight: { configurable: true, value: 400 },
      scrollHeight: { configurable: true, value: 40000 },
      clientWidth: { configurable: true, value: 600 },
      scrollWidth: { configurable: true, value: 1200 },
    });
    fireEvent.scroll(viewport!);

    await waitFor(() => {
      const verticalScrollbar = scrollArea?.querySelector('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]');
      const horizontalScrollbar = scrollArea?.querySelector('[data-slot="scroll-area-scrollbar"][data-orientation="horizontal"]');
      expect(verticalScrollbar).toHaveClass('w-2.5', 'p-0.5');
      expect(verticalScrollbar).not.toHaveClass('w-1');
      expect(horizontalScrollbar).toHaveClass('h-2.5', 'p-0.5');
      expect(horizontalScrollbar).not.toHaveClass('h-1');
    });

    expect(scrollArea).toHaveClass(
      '[&>[data-slot=scroll-area-scrollbar][data-orientation=vertical]]:py-2',
      '[&>[data-slot=scroll-area-scrollbar][data-orientation=vertical]>[data-slot=scroll-area-thumb]]:my-1',
      '[&>[data-slot=scroll-area-scrollbar][data-orientation=vertical]>[data-slot=scroll-area-thumb]]:before:-inset-y-2.5',
    );
  });

  it('stops bare URL autolinks before adjacent Chinese punctuation in markdown preview', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/README.md',
          name: 'README.md',
          content: '访问 https://8.216.9.10:8443/bijie-report/（首次会提示证书不受信任）。',
        })}
        onClose={vi.fn()}
      />,
    );

    const link = screen.getByRole('link', { name: 'https://8.216.9.10:8443/bijie-report/' });
    expect(link).toHaveAttribute('href', 'https://8.216.9.10:8443/bijie-report/');
  });

  it('renders markdown tables with horizontal scroll wrapper, refined table class, and preserved GFM column alignment', () => {
    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/README.md',
          name: 'README.md',
          content: [
            '| Method | Status | Latency |',
            '| :--- | :---: | ---: |',
            '| GET | `/health` | 12.4 |',
          ].join('\n'),
        })}
        onClose={vi.fn()}
      />,
    );

    const wrapper = document.querySelector('[data-slot="sftp-markdown-table"]');
    expect(wrapper).toBeInTheDocument();
    expect(wrapper).toHaveClass('overflow-x-auto', 'rounded-lg', 'border');

    const table = screen.getByRole('table');
    expect(table).toHaveClass('sftp-markdown-table');

    expect(screen.getByRole('columnheader', { name: 'Method' })).toHaveStyle({ textAlign: 'left' });
    expect(screen.getByRole('columnheader', { name: 'Status' })).toHaveStyle({ textAlign: 'center' });
    expect(screen.getByRole('columnheader', { name: 'Latency' })).toHaveStyle({ textAlign: 'right' });

    expect(screen.getByRole('cell', { name: 'GET' })).toHaveStyle({ textAlign: 'left' });
    expect(screen.getByRole('cell', { name: '/health' })).toHaveStyle({ textAlign: 'center' });
    expect(screen.getByRole('cell', { name: '12.4' })).toHaveStyle({ textAlign: 'right' });
  });

  it('renders an icon on the Windows choose-application action in the preview open menu', async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    const openFile = vi.fn().mockResolvedValue(undefined);
    try {
      render(
        <SftpPreviewDialog
          open
          content={response({ path: '/srv/notes.txt', name: 'notes.txt', content: 'hello', size: 5 })}
          onClose={vi.fn()}
          fileActions={{
            isRemote: false,
            open: openFile,
            getDefaultApplicationIcon: vi.fn().mockResolvedValue(null),
            listApplications: vi.fn().mockResolvedValue([]),
            reveal: vi.fn().mockResolvedValue(undefined),
            saveAs: vi.fn().mockResolvedValue(undefined),
          }}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'sftp.preview.openOptions' }));
      const chooseItem = await screen.findByRole('menuitem', { name: 'sftp.preview.chooseApplication' });
      expect(chooseItem).not.toHaveAttribute('data-inset', 'true');
      expect(chooseItem.querySelector('.lucide-app-window')).toBeInTheDocument();
      for (const menuItem of screen.getAllByRole('menuitem')) {
        expect(menuItem.querySelector('svg')).toBeInTheDocument();
      }
      fireEvent.click(chooseItem);
      await waitFor(() => {
        expect(openFile).toHaveBeenCalledWith({ path: '/srv/notes.txt', name: 'notes.txt', size: 5 }, 'system-picker');
      });
    } finally {
      if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
    }
  });

  it('supports entering edit mode with CodeEditor, saving remote edits, and handling conflicts when editActions is provided', async () => {
    const readForEdit = vi.fn().mockResolvedValue({
      path: '/srv/nginx.conf',
      name: 'nginx.conf',
      content: 'worker_processes 1;\n',
      size: 20,
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
      editable: true,
      largeFileMode: false,
      readOnlyReason: null,
      lineEnding: 'lf',
      hasBom: false,
      sha256: 'remote-hash-1',
      modifiedMs: 1_000,
    });
    const saveFile = vi.fn().mockResolvedValue({
      status: 'saved',
      path: '/srv/nginx.conf',
      size: 20,
      sha256: 'remote-hash-2',
      modifiedMs: 2_000,
    });
    const onSaved = vi.fn();

    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/nginx.conf',
          name: 'nginx.conf',
          content: 'worker_processes 1;\n',
          size: 20,
        })}
        onClose={vi.fn()}
        editActions={{
          isRemote: true,
          maxEditBytes: 5 * 1024 * 1024,
          readForEdit,
          saveFile,
          onSaved,
        }}
      />,
    );

    const header = document.querySelector<HTMLElement>('[data-slot="dialog-header"]');
    const toolbar = document.querySelector<HTMLElement>('[data-slot="sftp-preview-toolbar"]');
    expect(header).toBeInTheDocument();
    expect(toolbar).toBeInTheDocument();
    expect(within(header!).queryByRole('button', { name: 'editor.edit' })).not.toBeInTheDocument();

    const editButton = within(toolbar!).getByRole('button', { name: 'editor.edit' });
    expect(editButton).toHaveAttribute('data-variant', 'soft');
    expect(editButton.querySelector('svg')).not.toBeInTheDocument();
    fireEvent.click(editButton);

    await waitFor(() => {
      expect(readForEdit).toHaveBeenCalledWith('/srv/nginx.conf');
      expect(document.querySelector('[data-slot="code-editor"]')).toBeInTheDocument();
    });
    const editToolbar = document.querySelector<HTMLElement>('[data-slot="sftp-preview-toolbar"]');
    expect(editToolbar).toBeInTheDocument();
    expect(within(header!).queryByRole('button', { name: 'editor.save' })).not.toBeInTheDocument();
    expect(within(editToolbar!).getByRole('button', { name: 'editor.save' })).toBeDisabled();
    expect(within(editToolbar!).getByRole('button', { name: 'common.cancel' })).toBeEnabled();
    expect(editToolbar!.querySelector('[data-slot="sftp-preview-editing-status"]')).toHaveTextContent('editor.editing');

    // Exiting edit mode on a clean draft returns directly to read-only preview without closing the dialog.
    fireEvent.click(within(editToolbar!).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor"]')).not.toBeInTheDocument();
      expect(within(document.querySelector<HTMLElement>('[data-slot="sftp-preview-toolbar"]')!).getByRole('button', { name: 'editor.edit' })).toBeInTheDocument();
    });
  });

  it('keeps the partial-preview edit label compact inside the toolbar and auto-switches Markdown to source on edit', async () => {
    const readForEdit = vi.fn().mockResolvedValue({
      path: '/srv/README.md',
      name: 'README.md',
      content: '# Full title\n\nBody\n',
      size: 19,
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
      editable: true,
      largeFileMode: false,
      readOnlyReason: null,
      lineEnding: 'lf',
      hasBom: false,
      sha256: 'md-hash-1',
      modifiedMs: 1_000,
    });
    const saveFile = vi.fn();

    render(
      <SftpPreviewDialog
        open
        content={response({
          path: '/srv/README.md',
          name: 'README.md',
          content: '# Preview\n',
          size: 1024,
          truncated: true,
        })}
        onClose={vi.fn()}
        editActions={{
          isRemote: true,
          maxEditBytes: 5 * 1024 * 1024,
          readForEdit,
          saveFile,
        }}
      />,
    );

    const header = document.querySelector<HTMLElement>('[data-slot="dialog-header"]');
    const toolbar = document.querySelector<HTMLElement>('[data-slot="sftp-preview-toolbar"]');
    expect(within(header!).queryByRole('button', { name: 'editor.edit' })).not.toBeInTheDocument();
    expect(within(header!).queryByRole('button', { name: 'editor.loadFullToEdit' })).not.toBeInTheDocument();

    // Markdown opens in Preview tab with concise Edit button in the content toolbar.
    expect(within(toolbar!).getByRole('tab', { name: 'sftp.preview.view.preview', selected: true })).toBeInTheDocument();
    expect(header!.querySelector('[data-preview-partial="true"]')).toBeInTheDocument();
    const editButton = within(toolbar!).getByRole('button', { name: 'editor.edit' });
    fireEvent.click(editButton);

    // Entering edit mode switches Markdown directly to Source tab with CodeEditor and hides stale partial badge.
    await waitFor(() => {
      expect(readForEdit).toHaveBeenCalledWith('/srv/README.md');
      expect(within(document.querySelector<HTMLElement>('[data-slot="sftp-preview-toolbar"]')!).getByRole('tab', { name: 'sftp.preview.view.source', selected: true })).toBeInTheDocument();
      expect(document.querySelector('[data-slot="code-editor"]')).toBeInTheDocument();
    });
    expect(header!.querySelector('[data-preview-partial="true"]')).not.toBeInTheDocument();
    expect(header!.querySelector('[data-slot="sftp-preview-file-size"]')).toHaveTextContent('19 B');

    // Exiting edit mode restores the Preview tab.
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-slot="sftp-preview-toolbar"]')!).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor"]')).not.toBeInTheDocument();
      expect(within(document.querySelector<HTMLElement>('[data-slot="sftp-preview-toolbar"]')!).getByRole('tab', { name: 'sftp.preview.view.preview', selected: true })).toBeInTheDocument();
    });
  });

  it('guards dirty edit cancellation, switches Cancel to Done after saving, and disables toolbar Save on conflict', async () => {
    const onClose = vi.fn();
    const readForEdit = vi.fn().mockResolvedValue({
      path: '/srv/app.conf',
      name: 'app.conf',
      content: 'port=8080\n',
      size: 10,
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
      editable: true,
      largeFileMode: false,
      readOnlyReason: null,
      lineEnding: 'lf',
      hasBom: false,
      sha256: 'hash-1',
      modifiedMs: 1_000,
    });
    const saveFile = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'conflict',
        path: '/srv/app.conf',
        size: 15,
        sha256: 'hash-remote',
        modifiedMs: 2_000,
      })
      .mockResolvedValueOnce({
        status: 'saved',
        path: '/srv/app.conf',
        size: 24,
        sha256: 'hash-2',
        modifiedMs: 3_000,
      });

    render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/app.conf', name: 'app.conf', content: 'port=8080\n', size: 10 })}
        onClose={onClose}
        editActions={{
          isRemote: true,
          maxEditBytes: 5 * 1024 * 1024,
          readForEdit,
          saveFile,
        }}
      />,
    );

    const getToolbar = () => document.querySelector<HTMLElement>('[data-slot="sftp-preview-toolbar"]')!;
    fireEvent.click(within(getToolbar()).getByRole('button', { name: 'editor.edit' }));
    await waitFor(() => expect(document.querySelector('.cm-editor')).toBeInTheDocument());

    // Edit content inside CodeEditor.
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!);
    expect(view).not.toBeNull();
    act(() => {
      view!.dispatch({ changes: { from: 0, insert: '# local change\n' } });
    });

    const saveBtn = within(getToolbar()).getByRole('button', { name: 'editor.save' });
    expect(saveBtn).toBeEnabled();
    expect(saveBtn).toHaveAttribute('data-variant', 'default');

    // Trigger save conflict -> conflict banner appears and toolbar Save disables to defer to banner choices.
    fireEvent.click(saveBtn);
    await waitFor(() => expect(document.querySelector('[data-slot="code-editor-conflict-alert"]')).toBeInTheDocument());
    expect(within(getToolbar()).getByRole('button', { name: 'editor.save' })).toBeDisabled();
    expect(within(getToolbar()).getByRole('button', { name: 'editor.save' })).toHaveAttribute('data-variant', 'soft');

    // Force overwrite via conflict banner succeeds, updates header size, and switches Cancel -> Done.
    fireEvent.click(screen.getByRole('button', { name: 'editor.conflict.overwrite' }));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor-conflict-alert"]')).not.toBeInTheDocument();
      expect(within(getToolbar()).getByRole('button', { name: 'editor.done' })).toBeInTheDocument();
    });
    expect(document.querySelector('[data-slot="sftp-preview-file-size"]')).toHaveTextContent('24 B');
    expect(within(getToolbar()).getByRole('button', { name: 'editor.save' })).toBeDisabled();

    // Edit again and click Cancel -> UnsavedChangesDialog guards exit; Discard exits edit without closing dialog.
    act(() => {
      view!.dispatch({ changes: { from: 0, insert: '# unsaved\n' } });
    });
    fireEvent.click(within(getToolbar()).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(document.querySelector('[data-slot="unsaved-changes-dialog"]')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'editor.unsavedDialog.discard' }));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor"]')).not.toBeInTheDocument();
      expect(within(getToolbar()).getByRole('button', { name: 'editor.edit' })).toBeInTheDocument();
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('resets Markdown source find state across edit sessions and keeps CSV/archive toolbars unaffected', async () => {
    const readForEdit = vi.fn().mockResolvedValue({
      path: '/srv/notes.md',
      name: 'notes.md',
      content: '# Title\nhello world\n',
      size: 20,
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
      editable: true,
      largeFileMode: false,
      readOnlyReason: null,
      lineEnding: 'lf',
      hasBom: false,
      sha256: 'md-1',
      modifiedMs: 1_000,
    });

    const { rerender } = render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/notes.md', name: 'notes.md', content: '# Title\nhello world\n', size: 20 })}
        onClose={vi.fn()}
        editActions={{
          isRemote: false,
          maxEditBytes: 5 * 1024 * 1024,
          readForEdit,
          saveFile: vi.fn(),
        }}
      />,
    );

    const getToolbar = () => document.querySelector<HTMLElement>('[data-slot="sftp-preview-toolbar"]')!;
    // Switch to Source tab first, enter edit, open Find, exit edit, then re-enter edit.
    fireEvent.click(within(getToolbar()).getByRole('tab', { name: 'sftp.preview.view.source' }));
    fireEvent.click(within(getToolbar()).getByRole('button', { name: 'editor.edit' }));
    await waitFor(() => expect(document.querySelector('[data-slot="code-editor"]')).toBeInTheDocument());

    fireEvent.click(within(getToolbar()).getByRole('button', { name: 'sftp.preview.findInFile' }));
    await waitFor(() => expect(document.querySelector('[data-slot="code-editor-find-bar"]')).toBeInTheDocument());

    fireEvent.click(within(getToolbar()).getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(document.querySelector('[data-slot="code-editor"]')).not.toBeInTheDocument());

    fireEvent.click(within(getToolbar()).getByRole('button', { name: 'editor.edit' }));
    await waitFor(() => expect(document.querySelector('[data-slot="code-editor"]')).toBeInTheDocument());
    expect(document.querySelector('[data-slot="code-editor-find-bar"]')).not.toBeInTheDocument();

    // CSV toolbar without preview/trailing actions must not render an empty right-side wrapper or flex-wrap.
    rerender(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/data.csv', name: 'data.csv', content: 'a,b\n1,2\n', size: 8 })}
        onClose={vi.fn()}
      />,
    );
    const csvToolbarRow = getToolbar().firstElementChild as HTMLElement;
    expect(csvToolbarRow).not.toHaveClass('flex-wrap');
    const summaryGroup = csvToolbarRow.children[1] as HTMLElement;
    expect(summaryGroup.children).toHaveLength(1);
  });

  it('ignores stale readForEdit completion after navigating to another file', async () => {
    let resolveFirstEdit!: (value: {
      path: string;
      name: string;
      content: string;
      size: number;
      isText: boolean;
      contentEncoding: 'utf8';
      truncated: boolean;
      editable: boolean;
      largeFileMode: boolean;
      readOnlyReason: null;
      lineEnding: 'lf';
      hasBom: boolean;
      sha256: string;
      modifiedMs: number;
    }) => void;
    const readForEdit = vi.fn().mockImplementationOnce(
      () => new Promise((resolve) => { resolveFirstEdit = resolve; }),
    );
    const saveFile = vi.fn();

    const { rerender } = render(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/a.conf', name: 'a.conf', content: 'A\n', size: 2 })}
        onClose={vi.fn()}
        editActions={{
          isRemote: false,
          maxEditBytes: 5 * 1024 * 1024,
          readForEdit,
          saveFile,
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'editor.edit' }));
    await waitFor(() => expect(readForEdit).toHaveBeenCalledWith('/srv/a.conf'));

    // Navigate to file B before A's readForEdit settles.
    rerender(
      <SftpPreviewDialog
        open
        content={response({ path: '/srv/b.conf', name: 'b.conf', content: 'B\n', size: 2 })}
        onClose={vi.fn()}
        editActions={{
          isRemote: false,
          maxEditBytes: 5 * 1024 * 1024,
          readForEdit,
          saveFile,
        }}
      />,
    );

    await act(async () => {
      resolveFirstEdit({
        path: '/srv/a.conf',
        name: 'a.conf',
        content: 'A\n',
        size: 2,
        isText: true,
        contentEncoding: 'utf8',
        truncated: false,
        editable: true,
        largeFileMode: false,
        readOnlyReason: null,
        lineEnding: 'lf',
        hasBom: false,
        sha256: 'hash-a',
        modifiedMs: 1_000,
      });
      await Promise.resolve();
    });

    // File B must stay in read-only preview and not adopt stale editSession for A.
    expect(document.querySelector('[data-slot="code-editor"]')).not.toBeInTheDocument();
  });
});
