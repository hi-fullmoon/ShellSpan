import { createRef } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { initI18n, t } from '@/locales';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useCodeEditorDocumentStore } from '@/stores/codeEditorDocumentStore';
import { CodeEditor, type CodeEditorHandle } from '../code-editor';
import { resolveCodeEditorLanguageKey } from '../language-loader';

beforeAll(async () => {
  await initI18n('zh-CN');
});

afterEach(() => {
  useCodeEditorDocumentStore.getState().resetAll();
});

describe('CodeEditor', () => {
  it('renders editable document, propagates changes via replaceAllContent, and opens find/replace bar', async () => {
    const onChange = vi.fn();
    const onSave = vi.fn();
    const ref = createRef<CodeEditorHandle>();

    render(
      <TooltipProvider>
        <div data-slot="agent-workspace-file-preview-panel">
          <CodeEditor
            ref={ref}
            documentKey="local:/repo/app.js"
            value={'const x = 1;\nconst y = 2;\n'}
            fileName="app.js"
            onChange={onChange}
            onSave={onSave}
          />
        </div>
      </TooltipProvider>,
    );

    expect(screen.getByText(/const x = 1;/)).toBeInTheDocument();
    expect(document.querySelector('[data-slot="code-editor"]')).toHaveAttribute('data-readonly', 'false');

    act(() => {
      ref.current?.replaceAllContent('const x = 42;\n');
    });
    expect(onChange).toHaveBeenCalledWith('const x = 42;\n', expect.anything());
    expect(ref.current?.getValue()).toBe('const x = 42;\n');

    act(() => {
      ref.current?.openFind(true);
    });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor-find-bar"]')).toBeInTheDocument();
    });
    const findBar = document.querySelector<HTMLElement>('[data-slot="code-editor-find-bar"]')!;
    expect(findBar).toHaveClass('grid', 'grid-cols-[auto_minmax(0,1fr)_auto]');
    const findInput = screen.getByPlaceholderText(t('sftp.preview.findPlaceholder'));
    expect(findInput).toBeInTheDocument();
    expect(findInput).toHaveClass('px-2');
    expect(findInput.closest('[data-slot="input-group"]')?.querySelector('svg')).toBeNull();
    const replaceInput = screen.getByPlaceholderText(t('editor.find.replacePlaceholder'));
    expect(replaceInput.closest('[data-slot="input-group"]')).toHaveClass('col-start-2');
    expect(screen.getByRole('button', { name: t('editor.find.replaceOne') }).parentElement).toHaveClass('col-start-3');
  });

  it('respects readOnly and largeFileMode flags and hides replace controls in read-only mode', async () => {
    const ref = createRef<CodeEditorHandle>();

    render(
      <TooltipProvider>
        <CodeEditor
          ref={ref}
          documentKey="local:/repo/big.log"
          value={'line 1\nline 2'}
          fileName="big.log"
          readOnly
          largeFileMode
        />
      </TooltipProvider>,
    );

    const root = document.querySelector('[data-slot="code-editor"]');
    expect(root).toHaveAttribute('data-readonly', 'true');
    expect(root).toHaveAttribute('data-large-file', 'true');

    act(() => {
      ref.current?.replaceAllContent('blocked');
    });
    expect(ref.current?.getValue()).toBe('line 1\nline 2');

    act(() => {
      ref.current?.openFind(true);
    });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="code-editor-find-bar"]')).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /replace/i })).not.toBeInTheDocument();
  });

  it('triggers onSave on Cmd/Ctrl+S inside editor panel', () => {
    const onSave = vi.fn();
    render(
      <TooltipProvider>
        <div data-slot="agent-workspace-file-preview-panel">
          <CodeEditor
            documentKey="local:/repo/save.ts"
            value="export const ok = true;"
            fileName="save.ts"
            onSave={onSave}
          />
        </div>
      </TooltipProvider>,
    );

    const host = document.querySelector('[data-slot="code-editor-host"]') as HTMLElement;
    fireEvent.keyDown(host, { key: 's', metaKey: true });
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('renders 90-degree SVG fold gutter chevrons for foldable blocks without native title tooltips', async () => {
    render(
      <TooltipProvider>
        <div data-slot="agent-workspace-file-preview-panel">
          <CodeEditor
            documentKey="local:/repo/fold.js"
            value={'function demo() {\n  return {\n    ok: true,\n  };\n}\n'}
            fileName="fold.js"
          />
        </div>
      </TooltipProvider>,
    );

    const openMarker = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="code-editor-fold-marker"][data-state="open"]');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(openMarker).not.toHaveAttribute('title');
    expect(openMarker.querySelector('svg path')).toHaveAttribute('d', 'M6 9 12 15 18 9');

    fireEvent.click(openMarker);

    await waitFor(() => {
      const visibleClosedMarkers = Array.from(
        document.querySelectorAll<HTMLElement>('[data-slot="code-editor-fold-marker"][data-state="closed"]'),
      ).filter((el) => el.closest<HTMLElement>('.cm-gutterElement')?.style.visibility !== 'hidden');
      expect(visibleClosedMarkers.length).toBeGreaterThan(0);
      expect(visibleClosedMarkers[0].querySelector('svg path')).toHaveAttribute('d', 'M9 6 15 12 9 18');
    });
  });

  it('resolves language keys for common code and ops file names', () => {
    expect(resolveCodeEditorLanguageKey('app.tsx')).toBe('tsx');
    expect(resolveCodeEditorLanguageKey('Dockerfile')).toBe('dockerfile');
    expect(resolveCodeEditorLanguageKey('nginx.conf')).toBe('nginx');
    expect(resolveCodeEditorLanguageKey('.env.production')).toBe('properties');
    expect(resolveCodeEditorLanguageKey('Cargo.toml')).toBe('toml');
    expect(resolveCodeEditorLanguageKey('deploy.sh')).toBe('shell');
    expect(resolveCodeEditorLanguageKey('README.md')).toBe('markdown');
  });
});
