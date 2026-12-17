import { selectEditorText } from '@/tests/composer-editor-user';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@/tests/composer-editor-user';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiComposerSeat } from '../workspace/ai-composer-seat';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import type { FileReferenceList } from '@/types/agent-file-reference';
const result: FileReferenceList = { entries: [{ path: 'space dir', kind: 'directory' }, { path: 'plain.txt', kind: 'file' }], scope: null, status: 'ready', code: null, excluded: 0 };
const deferred = <T,>() => { let resolve!: (v:T)=>void; let reject!: (e: unknown)=>void; const promise = new Promise<T>((r,j)=>{resolve=r;reject=j;}); return { promise, resolve, reject }; };
beforeEach(async () => { useAppStore.setState({locale:'en-US'}); await initI18n('en-US'); });
afterEach(cleanup);
describe('composer path completion', () => {
  it('enters directories with Tab repeatedly and confirms the final directory with Enter', async () => {
    const user = userEvent.setup();
    const query = async (value: string): Promise<FileReferenceList> => {
      const directory = value.endsWith('/') ? value : '';
      const entries = await readdir(path.resolve(process.cwd(), directory), { withFileTypes: true });
      return { entries: entries.filter(entry => entry.isDirectory() && `${directory}${entry.name}`.startsWith(value))
        .map(entry => ({ path: `${directory}${entry.name}`, kind: 'directory' })), scope: null, status: 'ready', code: null, excluded: 0 };
    };
    render(<AiComposerSeat phase="hero" status="idle" onListFileReferences={query} />);
    const editor = screen.getByRole('textbox');
    await user.type(editor, '@');
    await user.click(await screen.findByRole('option', { name: 'Add folder' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(editor).toHaveFocus());
    await user.type(editor, 'src');
    await waitFor(() => expect(screen.getByRole('option', { name: 'src/' })).toHaveAttribute('aria-selected', 'true'));
    await user.keyboard('{Tab}');
    await waitFor(() => expect(editor.textContent).toBe('@src/'));
    const children = await screen.findAllByRole('option');
    const child = children[0].getAttribute('aria-label')!;
    await user.keyboard('{Tab}');
    await waitFor(() => expect(editor.textContent).toBe(`@${child}`));
    const descendants = await screen.findAllByRole('option');
    const selected = descendants[0].getAttribute('aria-label')!;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(editor.textContent).toBe(`@${selected} `));
    expect(screen.queryByRole('listbox')).toBeNull();
  });
  it('reopens a dismissed query after editing away and returning to the same text', async () => {
    const user=userEvent.setup(); const query=vi.fn(async()=>result);
    render(<AiComposerSeat phase="hero" status="idle" onListFileReferences={query}/>);
    const editor=screen.getByRole('textbox');
    await user.type(editor,'@plain'); await screen.findByRole('option',{name:'plain.txt'});
    await user.keyboard('{Escape}'); expect(screen.queryByRole('listbox')).toBeNull();
    await user.clear(editor); await user.type(editor,'@other'); await screen.findByRole('option',{name:'plain.txt'});
    await user.clear(editor); await user.type(editor,'@plain');
    expect(await screen.findByRole('option',{name:'plain.txt'})).toBeVisible();
  });
  it('completes quoted directories with a space, then sends raw text once', async () => {
    const user=userEvent.setup(); const submit=vi.fn(); const query=vi.fn(async (q:string)=>q.includes('/') ? {...result,entries:[{path:'space dir/file name.txt',kind:'file' as const}]} : result);
    render(<AiComposerSeat phase="hero" status="idle" onListFileReferences={query} onSubmit={submit}/>);
    const editor=screen.getByRole('textbox'); await user.type(editor,'hello @space');
    await screen.findByRole('option',{name:'space dir/'}); await user.keyboard('{Enter}');
    expect(editor.textContent).toBe('hello @"space dir/" '); expect(submit).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.type(editor, 'check');
    expect(editor.textContent).toBe('hello @"space dir/" check'); await user.keyboard('{Enter}');
    expect(submit).toHaveBeenCalledExactlyOnceWith('hello @"space dir/" check');
  });
  it('does not send during directory loading, empty results, or IME, and Escape dismisses', async () => {
    const user = userEvent.setup();
    const pending = deferred<void>();
    const submissions: string[] = [];
    const query = async (value: string): Promise<FileReferenceList> => {
      await pending.promise;
      const entries = await readdir(process.cwd(), { withFileTypes: true });
      return { entries: entries.filter(entry => entry.isDirectory() && entry.name.startsWith(value))
        .map(entry => ({ path: entry.name, kind: 'directory' })), scope: null, status: 'ready', code: null, excluded: 0 };
    };
    render(<AiComposerSeat phase="hero" status="idle" onListFileReferences={query} onSubmit={text => { submissions.push(text); }} />);
    const editor = screen.getByRole('textbox');
    await user.type(editor, '@');
    await user.click(await screen.findByRole('option', { name: 'Add folder' }));
    await waitFor(() => expect(editor).toHaveFocus());
    await user.type(editor, 'no-such-project-directory');
    await screen.findByText('Listing paths…');
    await user.keyboard('{Enter}');
    expect(submissions).toHaveLength(0);
    expect(editor).toHaveTextContent('@no-such-project-directory');
    fireEvent.compositionStart(editor);
    fireEvent.keyDown(editor, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(submissions).toHaveLength(0);
    fireEvent.compositionEnd(editor);
    await act(async () => pending.resolve());
    await screen.findByText('No matching files or directories');
    await user.keyboard('{Enter}');
    expect(submissions).toHaveLength(0);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
  });
  it('cancels deletion and scope navigation including ABA; stale success/finally never clears new query', async () => {
    const user=userEvent.setup(); const calls:{signal:AbortSignal,work:ReturnType<typeof deferred<FileReferenceList>>}[]=[];
    const query=vi.fn((_q:string,signal:AbortSignal)=>{const work=deferred<FileReferenceList>();calls.push({signal,work});return work.promise;});
    const {rerender}=render(<AiComposerSeat phase="hero" status="idle" skillsScopeKey="A" onListFileReferences={query}/>);
    await user.type(screen.getByRole('textbox'),'@zz'); await waitFor(()=>expect(calls).toHaveLength(1));
    rerender(<AiComposerSeat phase="hero" status="idle" skillsScopeKey="B" onListFileReferences={query}/>); await waitFor(()=>expect(calls).toHaveLength(2));
    rerender(<AiComposerSeat phase="hero" status="idle" skillsScopeKey="A" onListFileReferences={query}/>); await waitFor(()=>expect(calls).toHaveLength(3));
    expect(calls[0].signal.aborted && calls[1].signal.aborted).toBe(true);
    await act(async()=>{calls[0].work.resolve(result);calls[1].work.reject(new Error('old'));});
    expect(screen.getByText('Listing paths…')).toBeVisible(); expect(screen.queryByRole('option')).toBeNull();
    await act(async()=>calls[2].work.resolve({...result,entries:[{path:'new.txt',kind:'file'}]}));
    expect(await screen.findByRole('option')).toHaveTextContent('new.txt');
    await user.clear(screen.getByRole('textbox')); expect(calls[2].signal.aborted).toBe(true); expect(screen.queryByRole('listbox')).toBeNull();
  });
  it('uses active caret rather than the end, preserves email and suffix, and selects by mouse', async () => {
    const user=userEvent.setup();const query=vi.fn(async()=>result);
    render(<AiComposerSeat phase="hero" status="idle" defaultDraft="email a@b.com and @plxxx suffix" onListFileReferences={query}/>);
    const editor=screen.getByRole('textbox') as HTMLDivElement; await user.click(editor); await act(async () => selectEditorText(editor, 20,20));
    await user.click(await screen.findByRole('option',{name:'plain.txt'}));
    expect(editor.textContent!).toBe('email a@b.com and @plain.txt suffix');
  });
  it('requires explicit project selection before binding a remote root', async () => {
    const user=userEvent.setup();const query=vi.fn(async(_q:string,_signal:AbortSignal,root?:string)=>({...result,status:'error' as const,code:root ? 'Denied' : 'RootRequired',entries:[]}));
    render(<AiComposerSeat phase="hero" status="idle" skillsNeedsRoot projectTargetLabel="Remote target" onListFileReferences={query}/>);
    await user.type(screen.getByRole('textbox'),'@');
    expect(query).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('option', { name: 'Add folder' }));
    await user.type(screen.getByRole('textbox',{name:'Project directory'}),'/project');
    await user.click(screen.getByRole('button',{name:'Bind directory'})); expect(await screen.findByRole('alert')).toHaveTextContent('access was denied');
    expect(query.mock.calls[0]?.[0]).toBe('');
    expect(query.mock.calls[0]?.[2]).toBe('/project');
    expect(screen.getByTestId('ai-workspace-composer').textContent).toBe('@');
  });
  it('ignores backdrop clicks in the project root dialog while allowing Escape to close', async () => {
    const user=userEvent.setup();const query=vi.fn(async()=>result);
    render(<AiComposerSeat phase="hero" status="idle" skillsNeedsRoot projectTargetLabel="Remote target" onListFileReferences={query}/>);
    await user.type(screen.getByRole('textbox'),'@');
    await user.click(await screen.findByRole('option', { name: 'Add folder' }));
    await screen.findByRole('dialog');

    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
  it('reuses an in-flight same-directory query across narrower prefixes and shows loading skeleton', async () => {
    const user = userEvent.setup();
    const calls: { query: string; signal: AbortSignal; work: ReturnType<typeof deferred<FileReferenceList>> }[] = [];
    const query = vi.fn((value: string, signal: AbortSignal) => {
      const work = deferred<FileReferenceList>();
      calls.push({ query: value, signal, work });
      return work.promise;
    });
    render(<AiComposerSeat phase="active" status="idle" onListFileReferences={query} />);
    const editor = screen.getByRole('textbox');
    await user.type(editor, '@p');
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].query).toBe('p');
    expect(screen.getByText('Listing paths…')).toBeVisible();

    await user.type(editor, 'oem.txt');
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(false);
    expect(document.body.querySelector('[data-slot="ai-mention-loading-skeleton"]')).not.toBeNull();

    await act(async () => {
      calls[0].work.resolve({
        entries: [
          { path: 'package.json', kind: 'file' },
          { path: 'poem.txt', kind: 'file' },
        ],
        scope: null,
        status: 'ready',
        code: null,
        excluded: 0,
      });
    });
    expect(await screen.findByRole('option', { name: 'poem.txt' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'package.json' })).toBeNull();
    expect(document.body.querySelector('[data-slot="ai-mention-loading-skeleton"]')).toBeNull();
    expect(calls).toHaveLength(1);
  });
  it('filters cached non-truncated directories locally with zero extra queries', async () => {
    const user = userEvent.setup();
    const query = vi.fn(async (value: string): Promise<FileReferenceList> => ({
      entries: ([
        { path: 'package.json', kind: 'file' },
        { path: 'poem.txt', kind: 'file' },
        { path: 'public', kind: 'directory' },
      ] as const).filter(entry => entry.path.startsWith(value)),
      scope: null,
      status: 'ready',
      code: null,
      excluded: 0,
    }));
    render(<AiComposerSeat phase="active" status="idle" onListFileReferences={query} />);
    const editor = screen.getByRole('textbox');
    await user.type(editor, '@p');
    expect(await screen.findByRole('option', { name: 'poem.txt' })).toBeVisible();
    expect(screen.getByRole('option', { name: 'package.json' })).toBeVisible();
    expect(query).toHaveBeenCalledTimes(1);

    await user.type(editor, 'oe');
    await waitFor(() => expect(screen.queryByRole('option', { name: 'package.json' })).toBeNull());
    expect(screen.getByRole('option', { name: 'poem.txt' })).toBeVisible();
    expect(screen.queryByText('Listing paths…')).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('keeps filtered stale matches visible while refreshing a truncated directory', async () => {
    const user = userEvent.setup();
    const second = deferred<FileReferenceList>();
    const query = vi.fn((value: string) => {
      if (value === 'p') {
        return Promise.resolve<FileReferenceList>({
          entries: [
            { path: 'package.json', kind: 'file' },
            { path: 'poem.txt', kind: 'file' },
          ],
          scope: null,
          status: 'truncated',
          code: null,
          excluded: 0,
        });
      }
      return second.promise;
    });
    render(<AiComposerSeat phase="active" status="idle" onListFileReferences={query} />);
    const editor = screen.getByRole('textbox');
    await user.type(editor, '@p');
    expect(await screen.findByRole('option', { name: 'poem.txt' })).toBeVisible();
    expect(query).toHaveBeenCalledTimes(1);

    await user.type(editor, 'oem');
    await waitFor(() => expect(screen.queryByRole('option', { name: 'package.json' })).toBeNull());
    expect(screen.getByRole('option', { name: 'poem.txt' })).toBeVisible();
    await waitFor(() => expect(query).toHaveBeenCalledTimes(2));
    expect(query).toHaveBeenLastCalledWith('poem', expect.any(AbortSignal));

    await act(async () => {
      second.resolve({
        entries: [{ path: 'poem.txt', kind: 'file' }],
        scope: null,
        status: 'ready',
        code: null,
        excluded: 0,
      });
    });
    expect(await screen.findByRole('option', { name: 'poem.txt' })).toBeVisible();
    expect(screen.queryByText('Listing paths…')).toBeNull();
  });
  it('clears stale same-directory results immediately when switching to a non-extending prefix', async () => {
    const user = userEvent.setup();
    const next = deferred<FileReferenceList>();
    const query = vi.fn((value: string) => {
      if (value === 'poem') {
        return Promise.resolve<FileReferenceList>({
          entries: [{ path: 'poem.txt', kind: 'file' }],
          scope: null,
          status: 'ready',
          code: null,
          excluded: 0,
        });
      }
      return next.promise;
    });
    render(<AiComposerSeat phase="active" status="idle" onListFileReferences={query} />);
    const editor = screen.getByRole('textbox');
    await user.type(editor, '@poem');
    expect(await screen.findByRole('option', { name: 'poem.txt' })).toBeVisible();

    await user.clear(editor);
    await user.type(editor, '@zzz');
    expect(screen.queryByRole('option', { name: 'poem.txt' })).toBeNull();
    expect(screen.getByText('Listing paths…')).toBeVisible();
    await waitFor(() => expect(query).toHaveBeenLastCalledWith('zzz', expect.any(AbortSignal)));

    await act(async () => {
      next.resolve({
        entries: [{ path: 'zzz.log', kind: 'file' }],
        scope: null,
        status: 'ready',
        code: null,
        excluded: 0,
      });
    });
    expect(await screen.findByRole('option', { name: 'zzz.log' })).toBeVisible();
  });
});
