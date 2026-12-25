import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiAssistantMessageNode, AiConversationNode, AiToolNode, AiTurnProcessNode } from '@/lib/ai/conversation-node';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { AiToolExpandedContent, buildTurnFileDiffPreview } from '../ai-tool-presentation';
import {
  AiTurnChangesSummary,
  AiTurnFileBaselinesContext,
  AiTurnRollbackContext,
  buildConversationTurnBaselines,
  shouldAutoExpandAllFiles,
  splitFilePath,
  summarizeTurnFileChanges,
  useStableConversationTurnBaselines,
} from '../ai-turn-changes-summary';

function makeTool(overrides: Partial<AiToolNode>): AiToolNode {
  return {
    kind: 'tool',
    key: 'tool:1',
    sourceKind: 'agent',
    sessionId: 'sess-e',
    turnId: 'turn-1',
    stepId: 'step-1',
    firstSeq: 2,
    lastSeq: 3,
    timestamp: new Date().toISOString(),
    callId: 'call-1',
    name: 'apply_patch',
    nativeName: 'apply_patch',
    title: null,
    summary: '',
    state: 'succeeded',
    effect: 'stateChange',
    durationMs: 120,
    detailRef: { kind: 'agentTool', sessionId: 'sess-e', callId: 'call-1', turnId: 'turn-1', stepId: 'step-1' },
    evidenceRefs: [],
    input: {},
    output: null,
    error: null,
    target: null,
    idempotency: 'no',
    approval: null,
    ...overrides,
  };
}

function makeProcess(overrides: Partial<AiTurnProcessNode> = {}): AiTurnProcessNode {
  return {
    kind: 'turnProcess',
    key: 'turn-process:turn-1',
    sourceKind: 'agent',
    sessionId: 'sess-e',
    turnId: 'turn-1',
    stepId: null,
    firstSeq: 1,
    lastSeq: 8,
    timestamp: new Date().toISOString(),
    status: 'completed',
    answerGeneration: 'req-1',
    hasStartBoundary: true,
    hasEndBoundary: true,
    childKeys: [],
    children: [],
    ...overrides,
  };
}

describe('AiTurnChangesSummary', () => {
  beforeEach(async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
  });

  afterEach(cleanup);

  it('strips Windows verbatim prefixes in splitFilePath and merges verbatim and portable paths', () => {
    expect(splitFilePath('\\\\?\\C:\\Users\\zhengbiwen\\cool-page\\index.html')).toEqual({
      basename: 'index.html',
      directory: 'C:/Users/zhengbiwen/cool-page',
    });
    expect(splitFilePath('\\\\?\\C:\\index.html')).toEqual({
      basename: 'index.html',
      directory: 'C:/',
    });
    expect(splitFilePath('\\\\?\\UNC\\fileserver\\share\\cool-page\\server.js')).toEqual({
      basename: 'server.js',
      directory: '//fileserver/share/cool-page',
    });

    const writeTool = makeTool({
      key: 'tool:win-1',
      callId: 'call-win-1',
      name: 'write_file',
      nativeName: 'write_file',
      input: { path: 'C:\\Users\\zhengbiwen\\cool-page\\index.html', content: '<h1>a</h1>\n' },
      output: { path: 'C:\\Users\\zhengbiwen\\cool-page\\index.html', written: true },
    });
    const patchTool = makeTool({
      key: 'tool:win-2',
      callId: 'call-win-2',
      input: { path: '\\\\?\\C:\\Users\\zhengbiwen\\cool-page\\index.html', old_string: '<h1>a</h1>\n', new_string: '<h1>b</h1>\n' },
      output: { files: [{ path: '\\\\?\\C:\\Users\\zhengbiwen\\cool-page\\index.html' }] },
    });
    const summary = summarizeTurnFileChanges(makeProcess({ children: [writeTool, patchTool] }));
    expect(summary?.files).toHaveLength(1);
    expect(summary?.files[0]?.path).toBe('C:/Users/zhengbiwen/cool-page/index.html');
    expect(summary?.files[0]?.tools).toHaveLength(2);
  });

  it('does not render while the turn is still running or when only read/terminal tools ran', () => {
    const editTool = makeTool({
      input: { path: 'src/app.ts', old_string: 'a\n', new_string: 'b\nc\n' },
    });
    expect(summarizeTurnFileChanges(makeProcess({ status: 'running', hasEndBoundary: false, children: [editTool] }))).toBeNull();

    const readTool = makeTool({
      name: 'read_file',
      nativeName: 'read_file',
      input: { path: 'src/app.ts' },
    });
    expect(summarizeTurnFileChanges(makeProcess({ children: [readTool] }))).toBeNull();
  });

  it('aggregates multiple edits per file, excludes failed edits, and expands inline diff on click', () => {
    const firstEdit = makeTool({
      key: 'tool:1',
      callId: 'call-1',
      input: { path: 'etc/nginx/nginx.conf', old_string: 'worker_processes 1;\n', new_string: 'worker_processes auto;\nworker_rlimit_nofile 65535;\n' },
    });
    const secondEditSameFile = makeTool({
      key: 'tool:2',
      callId: 'call-2',
      input: { path: 'etc/nginx/nginx.conf', old_string: 'keepalive_timeout 65;\n', new_string: 'keepalive_timeout 30;\n' },
    });
    const failedEdit = makeTool({
      key: 'tool:3',
      callId: 'call-3',
      state: 'failed',
      input: { path: 'etc/nginx/broken.conf', old_string: 'a\n', new_string: 'b\n' },
    });
    const trashTool = makeTool({
      key: 'tool:4',
      callId: 'call-4',
      name: 'trash_file',
      nativeName: 'trash_file',
      input: { path: 'etc/nginx/old.conf' },
    });

    const process = makeProcess({
      children: [firstEdit, secondEditSameFile, failedEdit, trashTool],
      childKeys: [firstEdit.key, secondEditSameFile.key, failedEdit.key, trashTool.key],
    });
    const { container } = render(
      <div className="ai-panel-shell relative">
        <AiTurnChangesSummary process={process} />
      </div>,
    );

    const trigger = container.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!;
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveTextContent('2 files modified by tools');
    expect(container.querySelector('[data-ai-turn-changes-totals]')).toHaveTextContent('+3-2');

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText('etc/nginx/broken.conf')).not.toBeInTheDocument();
    expect(screen.getByText('Moved to Trash')).toBeInTheDocument();

    const fileButton = screen.getByRole('button', { name: 'View changes in etc/nginx/nginx.conf' });
    expect(fileButton.querySelector('.ai-turn-changes-basename')).toHaveTextContent('nginx.conf');
    expect(fileButton.querySelector('.ai-turn-changes-dir')).toHaveTextContent('etc/nginx');
    fireEvent.click(fileButton);

    const panelShell = container.querySelector('.ai-panel-shell')!;
    const dialog = screen.getByRole('dialog');
    expect(panelShell.contains(dialog)).toBe(true);
    expect(dialog).toHaveClass('ai-turn-changes-dialog', 'absolute', 'inset-0', 'z-[15]', 'min-h-0', 'flex-col', 'overflow-hidden');
    expect(dialog).toHaveAttribute('aria-modal', 'false');
    expect(dialog.querySelector('.ai-turn-changes-dialog-header')).toHaveClass('h-10', 'px-2.5');
    expect(dialog.querySelector('[data-slot="dialog-footer"]')).toBeNull();

    const reviewFiles = Array.from(
      dialog.querySelectorAll<HTMLElement>('[data-ai-turn-changes-review-file]'),
      (el) => el.dataset.aiTurnChangesReviewFile,
    );
    expect(reviewFiles).toEqual(['etc/nginx/nginx.conf', 'etc/nginx/old.conf']);

    const nginxReviewSection = dialog.querySelector('[data-ai-turn-changes-review-file="etc/nginx/nginx.conf"]')!;
    const oldReviewSection = dialog.querySelector('[data-ai-turn-changes-review-file="etc/nginx/old.conf"]')!;
    expect(nginxReviewSection.querySelector('.ai-turn-changes-review-trigger')).toHaveAttribute('aria-expanded', 'true');
    expect(oldReviewSection.querySelector('.ai-turn-changes-review-trigger')).toBeNull();
    expect(oldReviewSection.querySelector('.ai-turn-changes-review-row')).toHaveAttribute('data-static', '');
    expect(oldReviewSection.querySelector('[data-ai-turn-changes-file-body]')).toBeNull();
    expect(dialog.querySelectorAll('[data-ai-turn-changes-trash-notice]')).toHaveLength(1);
    expect(dialog.querySelector('[data-ai-turn-changes-trash-notice]')).toHaveTextContent('Moved to the system trash');

    const embeddedDiff = nginxReviewSection.querySelector('[data-ai-turn-changes-file-body] [data-ai-tool-view="diff"]');
    expect(embeddedDiff).toBeInTheDocument();
    expect(embeddedDiff).toHaveAttribute('data-embedded');
    expect(embeddedDiff?.querySelector('.ai-tool-surface-header')).toBeNull();
    expect(embeddedDiff?.querySelector('.ai-diff-counts')).toBeNull();
    expect(dialog.textContent).toContain('worker_processes auto;');
    expect(dialog.textContent).toContain('keepalive_timeout 30;');

    fireEvent.click(nginxReviewSection.querySelector<HTMLButtonElement>('.ai-turn-changes-review-trigger')!);
    expect(nginxReviewSection.querySelector('.ai-turn-changes-review-trigger')).toHaveAttribute('aria-expanded', 'false');

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const deletedButton = screen.getByRole('button', { name: 'View changes in etc/nginx/old.conf' });
    fireEvent.click(deletedButton);
    const reopenedDialog = screen.getByRole('dialog');
    expect(reopenedDialog.querySelectorAll('[data-ai-turn-changes-trash-notice]')).toHaveLength(1);
    expect(reopenedDialog.querySelector('[data-ai-turn-changes-review-file="etc/nginx/old.conf"] .ai-turn-changes-review-row')).toHaveAttribute('data-static', '');
    expect(screen.queryByRole('button', { name: 'Copy path' })).not.toBeInTheDocument();
  });

  it('opens a concise saved summary dialog instead of raw JSON for diff-less saves like save_vim_buffer', () => {
    const vimSave = makeTool({
      key: 'tool:vim-save',
      callId: 'call-vim-save',
      name: 'save_vim_buffer',
      nativeName: 'save_vim_buffer',
      input: {
        connectionPolicyBinding: 'secret-binding-hash',
        path: '/root/agent_vim_test.txt',
        snapshotId: 'snap-2',
      },
      output: {
        editor: 'vim',
        outcome: 'saved',
        snapshot: {
          lineCount: 3,
        },
      },
    });
    const process = makeProcess({
      children: [vimSave],
      childKeys: [vimSave.key],
    });
    const { container } = render(<AiTurnChangesSummary process={process} />);

    fireEvent.click(container.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!);
    const fileButton = screen.getByRole('button', { name: 'View changes in /root/agent_vim_test.txt' });
    fireEvent.click(fileButton);

    const dialog = screen.getByRole('dialog');
    expect(screen.getByText('Saved · 3 lines')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy path' })).not.toBeInTheDocument();
    expect(dialog.textContent).not.toContain('connectionPolicyBinding');
    expect(dialog.textContent).not.toContain('snap-2');
  });

  it('keeps per-file diff headers when hideHeader is set on a multi-file diff fallback', () => {
    const patchTool = makeTool({
      key: 'tool:multi-file',
      callId: 'call-multi-file',
      input: { patch: '' },
    });
    const { container } = render(
      <AiToolExpandedContent
        node={patchTool}
        compact
        showInput={false}
        hideHeader
        diffModel={{
          totalsKnown: true,
          hunks: [
            { path: 'src/a.ts', exact: true, oldStart: 1, newStart: 1, lines: [{ kind: 'added', text: 'const a = 1;' }] },
            { path: 'src/b.ts', exact: true, oldStart: 1, newStart: 1, lines: [{ kind: 'removed', text: 'const b = 2;' }] },
          ],
        }}
      />,
    );

    const titles = Array.from(container.querySelectorAll('.ai-tool-surface-header .ai-content-title'), (el) => el.textContent);
    expect(titles).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('folds long unchanged context runs with +N more lines and +10 steppers, and reconstructs expandable gaps from read_file baselines', () => {
    const contextBefore = Array.from({ length: 20 }, (_, idx) => `line-${String(idx + 1).padStart(2, '0')}`).join('\n');
    const contextAfter = Array.from({ length: 20 }, (_, idx) => `tail-${String(idx + 1).padStart(2, '0')}`).join('\n');
    const editTool = makeTool({
      key: 'tool:long-context',
      callId: 'call-long-context',
      input: {
        path: 'src/long.ts',
        old_string: `${contextBefore}\nold-target\n${contextAfter}\n`,
        new_string: `${contextBefore}\nnew-target\n${contextAfter}\n`,
      },
    });
    const { container } = render(
      <AiToolExpandedContent
        node={editTool}
        compact
        showCopyActions={false}
        showInput={false}
        hideHeader
        foldContext
        scrollable={false}
      />,
    );

    const foldButtons = container.querySelectorAll<HTMLButtonElement>('.ai-diff-fold-main');
    expect(foldButtons).toHaveLength(2);
    expect(foldButtons[0]).toHaveTextContent('+17 more lines');
    expect(foldButtons[1]).toHaveTextContent('+17 more lines');
    expect(container.textContent).not.toContain('line-01');
    expect(container.textContent).toContain('line-18');
    expect(container.textContent).toContain('new-target');

    const expandUpBtn = screen.getByRole('button', { name: 'Expand 10 lines up' });
    fireEvent.click(expandUpBtn);
    expect(container.querySelectorAll('.ai-diff-fold-main')[0]).toHaveTextContent('+7 more lines');
    expect(container.textContent).toContain('line-08');
    expect(container.textContent).not.toContain('line-01');

    fireEvent.click(container.querySelectorAll<HTMLButtonElement>('.ai-diff-fold-main')[0]);
    expect(container.querySelectorAll('.ai-diff-fold-main')).toHaveLength(1);
    expect(container.textContent).toContain('line-01');

    const baseLines = Array.from({ length: 40 }, (_, idx) => `row-${String(idx + 1).padStart(2, '0')}`);
    const baseText = `${baseLines.join('\n')}\n`;
    const readTool = makeTool({
      key: 'tool:read-base',
      callId: 'call-read-base',
      name: 'read_file',
      nativeName: 'read_file',
      input: { path: 'src/app.ts' },
      output: { path: 'src/app.ts', content: baseText, offset: 0, truncated: false, encoding: 'utf8' },
    });
    const firstPatch = makeTool({
      key: 'tool:edit-1',
      callId: 'call-edit-1',
      name: 'edit_file',
      nativeName: 'edit_file',
      input: { path: 'src/app.ts', old_string: 'row-04', new_string: 'row-04-updated' },
      output: { diff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -3,3 +3,3 @@\n row-03\n-row-04\n+row-04-updated\n row-05\n' },
    });
    const secondPatch = makeTool({
      key: 'tool:edit-2',
      callId: 'call-edit-2',
      name: 'edit_file',
      nativeName: 'edit_file',
      input: { path: 'src/app.ts', old_string: 'row-36', new_string: 'row-36-updated' },
      output: { diff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -35,3 +35,3 @@\n row-35\n-row-36\n+row-36-updated\n row-37\n' },
    });
    const turnWithRead = makeProcess({
      children: [readTool, firstPatch, secondPatch],
      childKeys: [readTool.key, firstPatch.key, secondPatch.key],
    });
    const { container: reviewContainer } = render(
      <div className="ai-panel-shell relative">
        <AiTurnChangesSummary process={turnWithRead} />
      </div>,
    );
    fireEvent.click(reviewContainer.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!);
    fireEvent.click(screen.getByRole('button', { name: 'View changes in src/app.ts' }));
    const reviewDialog = screen.getByRole('dialog');
    const middleFold = reviewDialog.querySelector<HTMLButtonElement>('.ai-diff-fold-main')!;
    expect(middleFold).toHaveTextContent('+25 more lines');
    expect(reviewDialog.textContent).toContain('row-04-updated');
    expect(reviewDialog.textContent).toContain('row-36-updated');
    expect(reviewDialog.textContent).not.toContain('row-15');
    fireEvent.click(reviewDialog.querySelector<HTMLButtonElement>('button[aria-label="Expand 10 lines down"]')!);
    expect(reviewDialog.textContent).toContain('row-15');

    const disjointTool = makeTool({
      key: 'tool:disjoint-hunks',
      callId: 'call-disjoint-hunks',
      input: { patch: '' },
    });
    const { container: disjointContainer } = render(
      <AiToolExpandedContent
        node={disjointTool}
        compact
        showCopyActions={false}
        showInput={false}
        hideHeader
        foldContext
        scrollable={false}
        diffModel={{
          totalsKnown: true,
          hunks: [
            { path: 'src/long.ts', exact: true, oldStart: 10, newStart: 10, lines: [{ kind: 'added', text: 'first-change' }] },
            { path: 'src/long.ts', exact: true, oldStart: 100, newStart: 100, lines: [{ kind: 'added', text: 'second-change' }] },
          ],
        }}
      />,
    );

    const gapCell = disjointContainer.querySelector('.ai-diff-gap-cell');
    expect(gapCell).toBeInTheDocument();
    expect(gapCell).toHaveTextContent('89 lines omitted');

    const pagedRead = makeTool({
      key: 'tool:read-paged',
      callId: 'call-read-paged',
      name: 'read_file',
      nativeName: 'read_file',
      input: { path: 'src/paged.ts', offset: 120 },
      output: { path: 'src/paged.ts', content: 'tail-only\n', truncated: false, encoding: 'utf8' },
    });
    const pagedEdit = makeTool({
      key: 'tool:edit-paged',
      callId: 'call-edit-paged',
      name: 'edit_file',
      nativeName: 'edit_file',
      input: { path: 'src/paged.ts', oldString: 'a', newString: 'b' },
    });
    const pagedSummary = summarizeTurnFileChanges(makeProcess({
      children: [pagedRead, pagedEdit],
      childKeys: [pagedRead.key, pagedEdit.key],
    }));
    expect(pagedSummary?.files[0]?.baseText).toBeNull();

    const turn1Write = makeTool({
      key: 'tool:turn1-write',
      callId: 'call-turn1-write',
      turnId: 'turn-1',
      name: 'write_file',
      nativeName: 'write_file',
      input: { path: 'demo/app.ts', content: baseText },
      output: { path: '/root/demo/app.ts', written: true },
    });
    const turn1Process = makeProcess({
      key: 'turn-process:turn-1',
      turnId: 'turn-1',
      children: [turn1Write],
      childKeys: [turn1Write.key],
    });
    const turn2Edit1 = makeTool({
      key: 'tool:turn2-edit1',
      callId: 'call-turn2-edit1',
      turnId: 'turn-2',
      name: 'edit_file',
      nativeName: 'edit_file',
      input: { path: 'demo/app.ts', oldString: 'row-04', newString: 'row-04-v2' },
      output: { diff: '--- a/demo/app.ts\n+++ b/demo/app.ts\n@@ -3,3 +3,3 @@\n row-03\n-row-04\n+row-04-v2\n row-05\n' },
    });
    const turn2Edit2 = makeTool({
      key: 'tool:turn2-edit2',
      callId: 'call-turn2-edit2',
      turnId: 'turn-2',
      name: 'edit_file',
      nativeName: 'edit_file',
      input: { path: 'demo/app.ts', oldString: 'row-36', newString: 'row-36-v2' },
      output: { diff: '--- a/demo/app.ts\n+++ b/demo/app.ts\n@@ -35,3 +35,3 @@\n row-35\n-row-36\n+row-36-v2\n row-37\n' },
    });
    const turn2Process = makeProcess({
      key: 'turn-process:turn-2',
      turnId: 'turn-2',
      children: [turn2Edit1, turn2Edit2],
      childKeys: [turn2Edit1.key, turn2Edit2.key],
    });
    const baselines = buildConversationTurnBaselines([turn1Process, turn2Process]);
    const { container: crossTurnContainer } = render(
      <AiTurnFileBaselinesContext.Provider value={baselines}>
        <div className="ai-panel-shell relative">
          <AiTurnChangesSummary process={turn2Process} />
        </div>
      </AiTurnFileBaselinesContext.Provider>,
    );
    fireEvent.click(crossTurnContainer.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!);
    fireEvent.click(screen.getByRole('button', { name: 'View changes in demo/app.ts' }));
    const crossTurnDialog = crossTurnContainer.querySelector('[role="dialog"]')!;
    expect(crossTurnDialog.querySelector('.ai-diff-fold-main')).toHaveTextContent('+25 more lines');
    expect(crossTurnDialog.querySelector('button[aria-label="Expand 10 lines down"]')).toBeInTheDocument();
    expect(crossTurnDialog.querySelector('button[aria-label="Expand 10 lines up"]')).toBeInTheDocument();
  });

  it('highlights the full summary header row when hovering the collapse trigger alongside the rollback action', () => {
    const editTool = makeTool({
      input: { path: 'src/app.ts', old_string: 'a\n', new_string: 'b\nc\n' },
    });
    const process = makeProcess({
      children: [editTool],
      childKeys: [editTool.key],
    });
    const onOpenRollback = vi.fn();

    const { container } = render(
      <AiTurnRollbackContext.Provider value={onOpenRollback}>
        <AiTurnChangesSummary process={process} />
      </AiTurnRollbackContext.Provider>,
    );

    const header = container.querySelector('.ai-turn-changes-header');
    const trigger = container.querySelector('.ai-turn-changes-trigger');
    const rollbackButton = container.querySelector('[data-testid="turn-changes-rollback-trigger"]');
    expect(header).toBeInTheDocument();
    expect(header?.contains(trigger)).toBe(true);
    expect(header?.contains(rollbackButton)).toBe(true);
    expect(rollbackButton?.querySelector('svg')).toBeNull();

    const turnFooterCss = readFileSync('src/components/ai/styles/turn-footer.css', 'utf8');
    expect(turnFooterCss).toContain('.ai-turn-changes-header:has(.ai-turn-changes-trigger:hover)');
    expect(turnFooterCss).not.toMatch(/^\.ai-turn-changes-trigger:hover\b/m);
  });

  it('preserves historical turn baseline map identity when a later turn updates', () => {
    const readTool = makeTool({
      key: 'tool:read-base',
      callId: 'call-read-base',
      name: 'read_file',
      nativeName: 'read_file',
      input: { path: 'src/base.ts' },
      output: { path: 'src/base.ts', content: 'line-1\nline-2\n', truncated: false },
    });
    const turn1 = makeProcess({
      key: 'turn-process:turn-1',
      turnId: 'turn-1',
      children: [readTool],
      childKeys: [readTool.key],
    });
    const turn2a = makeProcess({
      key: 'turn-process:turn-2',
      turnId: 'turn-2',
      children: [],
      childKeys: [],
    });
    const turn2b = makeProcess({
      key: 'turn-process:turn-2',
      turnId: 'turn-2',
      lastSeq: 99,
      children: [],
      childKeys: [],
    });

    const first = buildConversationTurnBaselines([turn1, turn2a]);
    const second = buildConversationTurnBaselines([turn1, turn2b]);
    expect(second.get(turn1.key)).toBe(first.get(turn1.key));
    expect(second.get(turn2b.key)).toBe(first.get(turn2a.key));
    expect(second.get(turn2b.key)?.get('src/base.ts')).toBe('line-1\nline-2\n');
  });

  it('defaults large multi-file reviews to expanding only the selected file, supports expand/collapse all and jump menu', async () => {
    const tools = Array.from({ length: 12 }, (_, idx) => makeTool({
      key: `tool:file-${idx}`,
      callId: `call-file-${idx}`,
      input: {
        path: `src/module-${idx}/file-${idx}.ts`,
        old_string: `export const v${idx} = 1;\n`,
        new_string: `export const v${idx} = 2;\n`,
      },
    }));
    const process = makeProcess({
      children: tools,
      childKeys: tools.map((tool) => tool.key),
    });

    const summary = summarizeTurnFileChanges(process)!;
    expect(shouldAutoExpandAllFiles(summary)).toBe(false);

    const { container } = render(
      <div className="ai-panel-shell relative">
        <AiTurnChangesSummary process={process} />
      </div>,
    );

    fireEvent.click(container.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!);
    fireEvent.click(screen.getByRole('button', { name: 'View changes in src/module-5/file-5.ts' }));

    const dialog = screen.getByRole('dialog');
    const triggers = Array.from(dialog.querySelectorAll<HTMLButtonElement>('.ai-turn-changes-review-trigger'));
    expect(triggers).toHaveLength(12);

    const expandedSections = dialog.querySelectorAll('.ai-turn-changes-review-trigger[aria-expanded="true"]');
    expect(expandedSections).toHaveLength(1);
    expect(
      dialog.querySelector('[data-ai-turn-changes-review-file="src/module-5/file-5.ts"] .ai-turn-changes-review-trigger'),
    ).toHaveAttribute('aria-expanded', 'true');
    expect(dialog.querySelectorAll('[data-ai-turn-changes-file-body]')).toHaveLength(1);
    expect(dialog.textContent).toContain('export const v5 = 2;');

    // Clicking another collapsed file expands it immediately.
    const file9Trigger = dialog.querySelector<HTMLButtonElement>(
      '[data-ai-turn-changes-review-file="src/module-9/file-9.ts"] .ai-turn-changes-review-trigger',
    )!;
    fireEvent.click(file9Trigger);
    expect(file9Trigger).toHaveAttribute('aria-expanded', 'true');
    expect(dialog.textContent).toContain('export const v9 = 2;');

    // File jump popover filters and expands the selected file.
    const jumpTrigger = screen.getByTestId('turn-changes-jump-trigger');
    fireEvent.click(jumpTrigger);
    const filterInput = screen.getByPlaceholderText('Filter by file name or path…');
    fireEvent.change(filterInput, { target: { value: 'module-11' } });
    fireEvent.keyDown(filterInput, { key: 'Enter' });
    expect(
      dialog.querySelector('[data-ai-turn-changes-review-file="src/module-11/file-11.ts"] .ai-turn-changes-review-trigger'),
    ).toHaveAttribute('aria-expanded', 'true');
    expect(dialog.textContent).toContain('export const v11 = 2;');

    // Expand all -> Collapse all header toggle.
    const toggleAll = screen.getByTestId('turn-changes-toggle-all');
    expect(toggleAll).toHaveAttribute('aria-label', 'Expand all');
    fireEvent.click(toggleAll);
    expect(toggleAll).toHaveAttribute('aria-label', 'Collapse all');
    await waitFor(() => {
      expect(dialog.querySelectorAll('[data-ai-turn-changes-file-body]')).toHaveLength(12);
    }, { timeout: 3000 });

    fireEvent.click(toggleAll);
    expect(dialog.querySelectorAll('.ai-turn-changes-review-trigger[aria-expanded="true"]')).toHaveLength(0);
    expect(dialog.querySelectorAll('[data-ai-turn-changes-file-body]')).toHaveLength(0);
  });

  it('paginates very large new-file diffs in review mode and caches buildTurnFileDiffPreview across mounts', () => {
    const largeContent = Array.from({ length: 450 }, (_, idx) => `export const line_${idx + 1} = ${idx + 1};`).join('\n');
    const writeTool = makeTool({
      key: 'tool:large-write',
      callId: 'call-large-write',
      name: 'write_file',
      nativeName: 'write_file',
      input: { path: 'src/large-generated.ts', content: largeContent },
    });

    const firstPreview = buildTurnFileDiffPreview('src/large-generated.ts', [writeTool], null);
    const secondPreview = buildTurnFileDiffPreview('src/large-generated.ts', [writeTool], null);
    expect(secondPreview).toBe(firstPreview);

    const process = makeProcess({
      children: [writeTool],
      childKeys: [writeTool.key],
    });
    const { container } = render(
      <div className="ai-panel-shell relative">
        <AiTurnChangesSummary process={process} />
      </div>,
    );

    fireEvent.click(container.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!);
    fireEvent.click(screen.getByRole('button', { name: 'View changes in src/large-generated.ts' }));

    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelectorAll('[data-diff="added"]')).toHaveLength(200);
    expect(dialog.querySelector('[data-diff-pagination] .ai-diff-fold-main')).toHaveTextContent('Show remaining 250 lines');

    fireEvent.click(screen.getByRole('button', { name: 'Show 200 more lines' }));
    expect(dialog.querySelectorAll('[data-diff="added"]')).toHaveLength(400);
    expect(dialog.querySelector('[data-diff-pagination] .ai-diff-fold-main')).toHaveTextContent('Show remaining 50 lines');

    fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-diff-pagination] .ai-diff-fold-main')!);
    expect(dialog.querySelectorAll('[data-diff="added"]')).toHaveLength(450);
    expect(dialog.querySelector('[data-diff-pagination]')).toBeNull();
  });

  it('synchronously scrolls the transcript viewport to reveal an expanded summary card clipped at the bottom', () => {
    const writeTool = makeTool({
      key: 'tool:reveal-write',
      callId: 'call-reveal-write',
      name: 'write_file',
      nativeName: 'write_file',
      input: { path: 'health-check.sh', content: '#!/bin/sh\necho ok\n' },
    });
    const process = makeProcess({
      children: [writeTool],
      childKeys: [writeTool.key],
    });
    const { container } = render(
      <div data-message-scroller-viewport="">
        <div data-slot="message-scroller-content" style={{ paddingTop: '20px', paddingBottom: '28px' }}>
          <div className="ai-turn-tail">
            <AiTurnChangesSummary process={process} />
          </div>
        </div>
      </div>,
    );

    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    const footer = container.querySelector<HTMLElement>('.ai-turn-tail')!;
    const card = container.querySelector<HTMLElement>('[data-ai-turn-changes]')!;
    let scrollTop = 200;
    const rect = (top: number, height: number) => ({
      top, bottom: top + height, height, left: 0, right: 320, width: 320, x: 0, y: top, toJSON: () => ({}),
    });
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, get: () => (card.hasAttribute('data-expanded') ? 533 : 500) },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
      getBoundingClientRect: { configurable: true, value: () => rect(0, 300) },
    });
    card.getBoundingClientRect = () => rect(200, card.hasAttribute('data-expanded') ? 71 : 38);
    footer.getBoundingClientRect = () => rect(200, card.hasAttribute('data-expanded') ? 105 : 72);

    fireEvent.click(container.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!);

    expect(scrollTop).toBe(233);
  });

  it('does not scroll an earlier turn when its expanded summary card still fits inside the viewport', () => {
    const writeTool = makeTool({
      key: 'tool:earlier-write',
      callId: 'call-earlier-write',
      name: 'write_file',
      nativeName: 'write_file',
      input: { path: 'earlier.sh', content: 'echo ok\n' },
    });
    const process = makeProcess({
      children: [writeTool],
      childKeys: [writeTool.key],
    });
    const { container } = render(
      <div data-message-scroller-viewport="">
        <div data-slot="message-scroller-content" style={{ paddingTop: '20px', paddingBottom: '28px' }}>
          <div data-slot="message-scroller-item" data-message-id="turn-1">
            <div className="ai-turn-tail">
              <AiTurnChangesSummary process={process} />
            </div>
          </div>
          <div data-slot="message-scroller-item" data-message-id="turn-2">
            Later turn
          </div>
        </div>
      </div>,
    );

    const viewport = container.querySelector<HTMLElement>('[data-message-scroller-viewport]')!;
    const footer = container.querySelector<HTMLElement>('.ai-turn-tail')!;
    const card = container.querySelector<HTMLElement>('[data-ai-turn-changes]')!;
    let scrollTop = 100;
    const rect = (top: number, height: number) => ({
      top, bottom: top + height, height, left: 0, right: 320, width: 320, x: 0, y: top, toJSON: () => ({}),
    });
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, get: () => 800 },
      scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
      getBoundingClientRect: { configurable: true, value: () => rect(0, 300) },
    });
    card.getBoundingClientRect = () => rect(180, card.hasAttribute('data-expanded') ? 71 : 38);
    footer.getBoundingClientRect = () => rect(180, card.hasAttribute('data-expanded') ? 105 : 72);

    fireEvent.click(container.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!);

    // Footer bottom is 285 <= 300 (viewport bottom); content bottom padding must not trigger scrolling on earlier turns.
    expect(scrollTop).toBe(100);
  });

  it('renders a single shared trash notice and compact non-expandable rows when multiple files are moved to trash', () => {
    const paths = [
      'Desktop/Others/copy-1.jpg',
      'Desktop/Others/invoice.pdf',
      'Desktop/Others/archive.zip',
      'Desktop/Work/guide.docx',
      'Desktop/Work/app.apk',
      'Desktop/Others/.DS_Store',
      'Desktop/report.txt',
    ];
    const tools = paths.map((path, idx) => makeTool({
      key: `tool:trash-${idx}`,
      callId: `call-trash-${idx}`,
      name: 'trash_file',
      nativeName: 'trash_file',
      input: { path },
    }));
    const process = makeProcess({
      children: tools,
      childKeys: tools.map((tool) => tool.key),
    });
    const { container } = render(
      <div className="ai-panel-shell relative">
        <AiTurnChangesSummary process={process} />
      </div>,
    );

    fireEvent.click(container.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!);
    fireEvent.click(screen.getByRole('button', { name: 'View changes in Desktop/Others/copy-1.jpg' }));

    const dialog = screen.getByRole('dialog');
    const notices = dialog.querySelectorAll('[data-ai-turn-changes-trash-notice]');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toHaveClass('px-3.5', 'py-2');
    expect(dialog.querySelectorAll('[data-slot="alert"]')).toHaveLength(1);
    expect(dialog.querySelectorAll('[data-ai-turn-changes-review-file]')).toHaveLength(7);
    expect(dialog.querySelectorAll('.ai-turn-changes-review-row[data-static]')).toHaveLength(7);
    expect(dialog.querySelectorAll('.ai-turn-changes-review-trigger')).toHaveLength(0);
    expect(dialog.querySelectorAll('[data-ai-turn-changes-file-body]')).toHaveLength(0);
    expect(screen.queryByTestId('turn-changes-toggle-all')).not.toBeInTheDocument();
  });

  it('uses a frameless InputGroup search bar, flush ScrollArea, and keyboard navigation in the jump-to-file popover', () => {
    const tools = Array.from({ length: 8 }, (_, idx) => makeTool({
      key: `tool:jump-${idx}`,
      callId: `call-jump-${idx}`,
      input: {
        path: `/root/todo-app/file-${idx}.ts`,
        old_string: `const a = ${idx};\n`,
        new_string: `const a = ${idx + 1};\n`,
      },
    }));
    const process = makeProcess({
      children: tools,
      childKeys: tools.map((tool) => tool.key),
    });
    const { container } = render(
      <div className="ai-panel-shell relative">
        <AiTurnChangesSummary process={process} />
      </div>,
    );

    fireEvent.click(container.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!);
    fireEvent.click(screen.getByRole('button', { name: 'View changes in /root/todo-app/file-0.ts' }));

    fireEvent.click(screen.getByTestId('turn-changes-jump-trigger'));

    const popover = document.querySelector<HTMLElement>('.ai-turn-changes-jump-popover');
    expect(popover).not.toBeNull();
    expect(popover).toHaveClass('p-0', 'gap-0', 'overflow-hidden');
    expect(popover?.querySelector('.ai-turn-changes-jump-search[data-slot="input-group"]')).not.toBeNull();
    expect(popover?.querySelector('[data-slot="turn-changes-jump-separator"] [data-slot="separator"]')).not.toBeNull();
    expect(popover?.querySelector('ul')).toHaveClass('p-1.5', 'group-data-[has-overflow-y]/scroll-area:pr-3');

    const searchInput = screen.getByRole('searchbox', { name: 'Filter by file name or path…' });
    const items = popover!.querySelectorAll<HTMLButtonElement>('.ai-turn-changes-jump-item');
    expect(items).toHaveLength(8);

    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(searchInput);

    fireEvent.change(searchInput, { target: { value: 'does-not-exist' } });
    expect(screen.getByRole('status')).toHaveTextContent('No matching files');

    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(searchInput).toHaveValue('');
    expect(popover?.querySelectorAll('.ai-turn-changes-jump-item')).toHaveLength(8);

    const foundationCss = readFileSync('src/components/ai/styles/foundation.css', 'utf8');
    expect(foundationCss).toContain('.ai-turn-changes-jump-popover');
  });

  it('uses shared horizontal ScrollArea instead of native overflow for diff sections in the review overlay', () => {
    const editTool = makeTool({
      key: 'tool:wide-diff',
      callId: 'call-wide-diff',
      input: {
        path: 'src/wide.ts',
        old_string: 'const a = 1;\n',
        new_string: `const a = "${'x'.repeat(160)}";\n`,
      },
    });
    const process = makeProcess({
      children: [editTool],
      childKeys: [editTool.key],
    });
    const { container } = render(
      <div className="ai-panel-shell relative">
        <AiTurnChangesSummary process={process} />
      </div>,
    );

    fireEvent.click(container.querySelector<HTMLButtonElement>('.ai-turn-changes-trigger')!);
    fireEvent.click(screen.getByRole('button', { name: 'View changes in src/wide.ts' }));

    const dialog = screen.getByRole('dialog');
    const diffContent = dialog.querySelector<HTMLElement>('.ai-diff-content');
    expect(diffContent).not.toBeNull();
    expect(diffContent).toHaveAttribute('data-slot', 'scroll-area');
    expect(diffContent).toHaveClass('max-h-none', 'overflow-hidden');
    expect(diffContent).not.toHaveClass('ai-tool-scroll-area');

    const viewport = diffContent?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    expect(viewport).not.toBeNull();
    expect(viewport?.style.overflowY).toBe('hidden');
    expect(diffContent?.querySelector('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]')).toBeNull();

    const turnFooterCss = readFileSync('src/components/ai/styles/turn-footer.css', 'utf8');
    expect(turnFooterCss).not.toMatch(/\.ai-turn-changes-dialog\s+\.ai-diff-content\s*\{\s*overflow-x:\s*auto;/);
    expect(turnFooterCss).not.toMatch(/\.ai-turn-changes-dialog\s+\.ai-diff-content\[data-has-overflow-x\]\s+\.ai-diff-body\s*\{\s*padding-bottom:/);
  });

  it('preserves turnFileBaselines map identity while assistant text streams without process changes', () => {
    const readTool = makeTool({
      key: 'tool:read-1',
      callId: 'call-read-1',
      name: 'read_file',
      nativeName: 'read_file',
      input: { path: 'src/app.ts' },
      output: { ok: true, content: 'export const x = 1;\n', offset: 0, truncated: false },
    });
    const process1 = makeProcess({
      key: 'turn-process:turn-1',
      turnId: 'turn-1',
      children: [readTool],
      childKeys: [readTool.key],
    });
    const makeAssistant = (seq: number, text: string): AiAssistantMessageNode => ({
      kind: 'assistantMessage',
      key: 'assistant:turn-2',
      sourceKind: 'agent',
      sessionId: 'sess-e',
      turnId: 'turn-2',
      stepId: 'step-1',
      firstSeq: 10,
      lastSeq: seq,
      timestamp: new Date().toISOString(),
      messageId: 'msg-2',
      requestId: 'req-2',
      blocks: [{ type: 'text', text }],
      state: 'streaming',
    });

    const { result, rerender } = renderHook(
      ({ nodes }: { nodes: readonly AiConversationNode[] }) => useStableConversationTurnBaselines(nodes),
      { initialProps: { nodes: [process1, makeAssistant(10, 'Hello')] as readonly AiConversationNode[] } },
    );
    const first = result.current;
    rerender({ nodes: [process1, makeAssistant(11, 'Hello world')] });
    expect(result.current).toBe(first);

    // Even a new turnProcess without file-baseline changes keeps prior turn entries stable
    // and only updates when a new process key appears.
    const process2 = makeProcess({
      key: 'turn-process:turn-2',
      turnId: 'turn-2',
      children: [],
      childKeys: [],
    });
    rerender({ nodes: [process1, process2, makeAssistant(12, 'Hello world!')] });
    const second = result.current;
    expect(second).not.toBe(first);
    expect(second.get(process2.key)?.get('src/app.ts')).toBe('export const x = 1;\n');
    rerender({ nodes: [process1, { ...process2, lastSeq: 13 }, makeAssistant(13, 'Hello world!!')] });
    expect(result.current).toBe(second);
  });
});
