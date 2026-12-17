import { selectEditorText } from '@/tests/composer-editor-user';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@/tests/composer-editor-user';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { AiComposerSeat } from '../workspace/ai-composer-seat';
import { builtinSkillPreview } from '@/lib/ai/builtin-skills';
import { decodeDocumentMessage } from '@/lib/ai/document-message';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import type { SkillUserList } from '@/types/agent-skill';

beforeEach(async () => { Element.prototype.scrollIntoView = vi.fn(); useAppStore.setState({ locale: 'en-US' }); await initI18n('en-US'); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('slash skill menu', () => {
  it('preloads before opening and reuses the result across repeated openings', async () => {
    let requests = 0;
    const query = async () => { requests++; return builtinSkillPreview; };
    const user = userEvent.setup();
    render(<AiComposerSeat phase="hero" status="idle" onListSkills={query} />);
    await waitFor(() => expect(requests).toBe(1));
    expect(screen.queryByRole('listbox')).toBeNull();
    const editor = screen.getByRole('textbox');
    for (let count = 0; count < 3; count++) {
      await user.clear(editor);
      await user.type(editor, '/');
      expect(await screen.findAllByRole('option')).toHaveLength(builtinSkillPreview.entries.length);
      expect(screen.queryByText('Loading skills…')).toBeNull();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    }
    expect(requests).toBe(1);
  });
  it('lists without a directory, filters locally, inserts with keyboard and sends only after selection', async () => {
    const user = userEvent.setup(); const query = vi.fn(async () => builtinSkillPreview); const submit = vi.fn();
    render(<AiComposerSeat phase="hero" status="idle" skillsNeedsRoot onListSkills={query} onSubmit={submit} />);
    expect(screen.queryByRole('button', { name: 'Skills' })).toBeNull();
    const editor = screen.getByRole('textbox');
    await user.type(editor, '/');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(builtinSkillPreview.entries.length));
    expect(screen.getByRole('option', { name: /log-triage/ })).toBeVisible();
    expect(screen.getByRole('option', { name: /incident-triage/ })).toBeVisible();
    const popup = screen.getByRole('listbox').closest('.ai-completion-popup');
    expect(popup?.querySelector('[data-slot="card"]')).toBeNull();
    expect(popup?.querySelector('[data-slot="popover-header"]')).toBeNull();
    expect(screen.getByRole('group', { name: 'Skills' })).toBeVisible();
    expect(popup).toHaveClass('h-[360px]', 'overflow-hidden');
    expect(screen.getByRole('listbox')).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
    expect(screen.getByRole('listbox').closest('[data-mention-completion]')).not.toBeNull();
    const hovered = screen.getByRole('option', { name: '/disk-cleanup' });
    await user.hover(hovered);
    expect(screen.getAllByRole('option', { selected: true })).toEqual([hovered]);
    expect(editor).toHaveAttribute('aria-activedescendant', hovered.id);
    expect(screen.queryByRole('dialog')).toBeNull(); expect(query).toHaveBeenCalledWith();
    await user.type(editor, 'net');
    expect(screen.getAllByRole('option')).toHaveLength(1); expect(query).toHaveBeenCalledTimes(1);
    await user.keyboard('{Enter}');
    expect(editor.textContent).toBe('/network-diagnosis '); expect(submit).not.toHaveBeenCalled();
    await user.keyboard('{Enter}'); expect(submit).toHaveBeenCalledTimes(1);
    expect(decodeDocumentMessage(submit.mock.calls[0][0])).toMatchObject({ text: '/network-diagnosis ', skills: ['network-diagnosis'] });
  });
  it('replaces the token at the caret and keeps surrounding text and paths', async () => {
    const user = userEvent.setup(); const query = vi.fn(async () => builtinSkillPreview);
    let submitted = '';
    render(<AiComposerSeat phase="hero" status="idle" defaultDraft="check /syszzz then /var/log" onListSkills={query} onSubmit={value => { submitted = value; }} />);
    const editor = screen.getByRole('textbox') as HTMLDivElement;
    await user.click(editor); await act(async () => selectEditorText(editor, 10, 10));
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
    await user.click(await screen.findByRole('option', { name: /system-status/ }));
    expect(editor.textContent).toBe('check /system-status then /var/log');
    // Restore the insertion caret after the controlled editor value has committed.
    await act(async () => { frames.splice(0).forEach(callback => callback(performance.now())); });
    expect(screen.queryByRole('listbox')).toBeNull();
    await act(async () => selectEditorText(editor, editor.textContent!.length, editor.textContent!.length));
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(decodeDocumentMessage(submitted)).toMatchObject({ text: 'check /system-status then /var/log', skills: ['system-status'] });
  });
  it('supports arrow keys, Tab, Escape and reopening after editing', async () => {
    const user = userEvent.setup(); render(<AiComposerSeat phase="hero" status="idle" onListSkills={async () => builtinSkillPreview} />);
    const editor = screen.getByRole('textbox'); await user.type(editor, '/'); await screen.findByRole('option', { name: /system-status/ });
    await user.keyboard('{ArrowDown}{Tab}'); expect(editor.textContent).toBe('/service-diagnosis ');
    await user.clear(editor); await user.type(editor, '/'); await screen.findByRole('listbox');
    await user.keyboard('{Escape}'); expect(screen.queryByRole('listbox')).toBeNull();
    await user.clear(editor); await user.type(editor, '/'); expect(await screen.findByRole('listbox')).toBeVisible();
  });
  it('does not send while loading, on empty results or during IME', async () => {
    let resolve!: (value: SkillUserList) => void;
    const pending = new Promise<SkillUserList>(done => { resolve = done; });
    const user = userEvent.setup(); const submit = vi.fn();
    render(<AiComposerSeat phase="hero" status="idle" onListSkills={() => pending} onSubmit={submit} />);
    const editor = screen.getByRole('textbox'); await user.type(editor, '/missing'); await user.keyboard('{Enter}');
    const group = screen.getByRole('group', { name: 'Skills' });
    const loading = screen.getByText('Loading skills…');
    expect(group).toContainElement(loading);
    expect(group.firstElementChild).toHaveTextContent('Skills');
    expect(loading.closest('[role="status"]')).toHaveClass('px-1.5', 'py-1', 'text-xs');
    expect(submit).not.toHaveBeenCalled();
    fireEvent.compositionStart(editor); fireEvent.keyDown(editor, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(submit).not.toHaveBeenCalled(); fireEvent.compositionEnd(editor);
    await act(async () => resolve(builtinSkillPreview));
    const emptyTitle = await screen.findByText('No matching skills');
    expect(screen.queryByRole('group', { name: 'Skills' })).toBeNull();
    expect(screen.getByRole('listbox')).toContainElement(emptyTitle);
    expect(emptyTitle).toHaveClass('text-xs', 'leading-5', 'font-normal', 'text-muted-foreground');
    expect(emptyTitle.closest('[data-slot="empty-state"]')).toHaveAttribute('data-size', 'sm');
    expect(emptyTitle.closest('[data-slot="panel-empty-state"]')).toHaveClass('min-h-0', 'flex-1', 'items-center', 'justify-center');
    expect(emptyTitle.closest('[data-slot="panel-empty-state"]')?.parentElement).toHaveClass('min-h-full', 'justify-center');
    await user.keyboard('{Enter}'); expect(submit).not.toHaveBeenCalled();
  });
  it('keeps an unavailable-skills notice inset from the popup edge', async () => {
    const user = userEvent.setup();
    render(<AiComposerSeat phase="hero" status="idle" onListSkills={async () => ({
      sessionId: 'session', status: 'unavailable', revision: null, entries: [], diagnostics: [],
    })} />);
    await user.type(screen.getByRole('textbox'), '/');
    const notice = await screen.findByText('Skills unavailable for this target');
    expect(notice.closest('[role="status"]')).toHaveClass('px-2', 'pt-2');
    expect(screen.queryByRole('group', { name: 'Skills' })).toBeNull();
    expect(screen.queryByText('No matching skills')).toBeNull();
  });
  it('drops old results across scope changes including A to B to A', async () => {
    const calls: ((value: SkillUserList) => void)[] = [];
    const query = vi.fn(() => new Promise<SkillUserList>(resolve => calls.push(resolve)));
    const user = userEvent.setup(); const { rerender } = render(<AiComposerSeat phase="hero" status="idle" skillsScopeKey="A" onListSkills={query} />);
    await user.type(screen.getByRole('textbox'), '/'); await waitFor(() => expect(calls).toHaveLength(1));
    rerender(<AiComposerSeat phase="hero" status="idle" skillsScopeKey="B" onListSkills={query} />); await waitFor(() => expect(calls).toHaveLength(2));
    rerender(<AiComposerSeat phase="hero" status="idle" skillsScopeKey="A" onListSkills={query} />); await waitFor(() => expect(calls).toHaveLength(3));
    await act(async () => { calls[0](builtinSkillPreview); calls[1](builtinSkillPreview); });
    expect(screen.queryByRole('option')).toBeNull();
    await act(async () => calls[2]({ ...builtinSkillPreview, entries: [] }));
    expect(await screen.findByText('No matching skills')).toBeVisible();
  });
  it('keeps cached skills when onListSkills identity changes within the same scope', async () => {
    const fetchSkills = vi.fn(async () => builtinSkillPreview);
    const { rerender } = render(<AiComposerSeat phase="hero" status="idle" skillsScopeKey="same-scope" onListSkills={() => fetchSkills()} />);
    await waitFor(() => expect(fetchSkills).toHaveBeenCalledTimes(1));
    rerender(<AiComposerSeat phase="hero" status="idle" skillsScopeKey="same-scope" onListSkills={() => fetchSkills()} />);
    rerender(<AiComposerSeat phase="hero" status="idle" skillsScopeKey="same-scope" onListSkills={() => fetchSkills()} />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchSkills).toHaveBeenCalledTimes(1);
  });
  it('searches Chinese descriptions and preserves file completion', async () => {
    useAppStore.setState({ locale: 'zh-CN' }); await initI18n('zh-CN');
    const user = userEvent.setup(); const files = vi.fn(async () => ({ status: 'ready' as const, scope: null, code: null, excluded: 0, entries: [{ path: 'log.txt', kind: 'file' as const }] }));
    render(<AiComposerSeat phase="hero" status="idle" onListSkills={async () => builtinSkillPreview} onListFileReferences={files} />);
    const editor = screen.getByRole('textbox'); await user.type(editor, '/磁盘');
    await user.click(await screen.findByRole('option', { name: /disk-cleanup/ }));
    expect(editor.textContent).toBe('/disk-cleanup ');
    await user.type(editor, '@log'); await user.click(await screen.findByRole('option', { name: 'log.txt' }));
    expect(editor.textContent).toBe('/disk-cleanup @log.txt ');
  });
});
