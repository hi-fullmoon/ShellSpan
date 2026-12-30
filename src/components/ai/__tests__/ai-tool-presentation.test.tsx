import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';

import { AiToolExpandedContent, AiToolGroupRow, AiToolRow, classifyAiTool, toolDiffPreview, toolOutputForCopy } from '@/components/ai/workspace/ai-tool-presentation';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import skillsCapture from '@/tests/fixtures/agent-skills-runtime.json';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import type { AgentSessionEvent } from '@/types/agent-session';
import readRecoveryCapture from '@/tests/fixtures/tool-result-read-recovery.json';
import { conversationFoldRecording } from '@/tests/fixtures/conversation-fold-runtime';

function capturedRead(recovered: boolean): AiConversationNodeOf<'tool'> {
  const events = readRecoveryCapture as readonly AgentSessionEvent[];
  const tools = projectAgentChatNodes(recovered ? events : events.slice(0, 2))
    .flatMap(item => item.kind === 'turnProcess' ? item.children : [])
    .filter((item): item is AiConversationNodeOf<'tool'> => item.kind === 'tool');
  return tools[0];
}

const command = 'powershell $f="$env:USERPROFILE\\todo.html"; $c=Get-Content $f; Write-Output $c';
const node: AiConversationNodeOf<'tool'> = {
  kind: 'tool', key: 'tool:long-command', sourceKind: 'agent',
  sessionId: 'tool-presentation', turnId: 'turn-1', stepId: 'step-1',
  firstSeq: 1, lastSeq: 2, timestamp: '2026-09-19T00:00:00.000Z',
  callId: 'long-command', name: 'run_terminal_command', nativeName: null, title: null,
  summary: 'Read the file', state: 'succeeded', effect: 'readOnly', durationMs: 1,
  evidenceRefs: [], detailRef: { kind: 'agentTool', sessionId: 'tool-presentation', callId: 'long-command' },
  input: { command }, output: 'File contents', error: null,
  target: null, idempotency: null, approval: null,
};

beforeEach(async () => {
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
});

afterEach(cleanup);

describe('AI tool presentation', () => {
  it.each(['zh-CN', 'en-US'] as const)('shows the recorded plan as a structured surface inline in %s', async locale => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const plan = projectAgentChatNodes(conversationFoldRecording.completed.events)
      .flatMap(item => item.kind === 'turnProcess' ? item.children : [])
      .find((item): item is AiConversationNodeOf<'tool'> => item.kind === 'tool' && item.name === 'update_plan');
    expect(plan).toBeDefined();
    const { container } = render(<AiToolRow node={plan!} />);
    await userEvent.setup().click(screen.getByRole('button'));
    const surface = container.querySelector('[data-ai-tool-view="plan"]');
    expect(surface).toBeInTheDocument();
    expect(container.querySelectorAll('.ai-io-section')).toHaveLength(0);
    const headerTitle = surface?.querySelector('.ai-content-title');
    expect(headerTitle).toHaveTextContent(locale === 'zh-CN' ? '5 已完成' : '5 completed');
    expect(headerTitle?.querySelector('.ai-plan-version')).toHaveTextContent('v7');
    expect(surface?.querySelector('.ai-plan-explanation')).toHaveTextContent('本轮仅使用只读工具');
    const stepItems = surface?.querySelectorAll('.ai-plan-step') ?? [];
    expect(stepItems).toHaveLength(5);
    expect(stepItems[0]).toHaveAttribute('data-status', 'completed');
    expect(stepItems[0]).toHaveTextContent('清点剩余未细读模块与协议文档');
    expect(stepItems[0]).toHaveTextContent('list_directory 获取 src-tauri/src/agent_runtime');
    expect(screen.queryByText(locale === 'zh-CN' ? '查看详情' : 'View details')).not.toBeInTheDocument();
  });

  it('normalizes update_plan step aliases and falls back to raw IO on failure or empty payload', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    const aliasNode: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:plan-alias',
      callId: 'plan-alias',
      name: 'update_plan',
      title: 'Update task plan',
      input: {
        steps: [
          { step: 'Inspect logs', status: 'in_progress', description: 'Check recent errors' },
          { id: 'verify', status: 'blocked' },
        ],
      },
      output: null,
    };
    const { container, rerender } = render(<AiToolExpandedContent node={aliasNode} />);
    const planSurface = container.querySelector('[data-ai-tool-view="plan"]');
    expect(planSurface).toBeInTheDocument();
    expect(planSurface?.querySelector('.ai-content-title')).toHaveTextContent('1 进行中 · 1 已阻塞');
    const items = planSurface?.querySelectorAll('.ai-plan-step') ?? [];
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAttribute('data-status', 'inProgress');
    expect(items[0]).toHaveTextContent('Inspect logs');
    expect(items[0]).toHaveTextContent('Check recent errors');
    expect(items[1]).toHaveAttribute('data-status', 'blocked');
    expect(items[1]).toHaveTextContent('verify');

    rerender(<AiToolExpandedContent node={{ ...aliasNode, state: 'failed', output: { error: 'Invalid plan' } }} />);
    expect(container.querySelector('[data-ai-tool-view="plan"]')).not.toBeInTheDocument();
    expect(container.querySelector('[data-ai-tool-view="generic"]')).toBeInTheDocument();
  });

  it.each(['zh-CN', 'en-US'] as const)('renders every specialized inline tool surface in %s', async locale => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const path = `${process.cwd()}/package.json`;
    const file = readFileSync(path, 'utf8');
    const codePath = 'scripts/checks/check-ai-panel-styles.mjs';
    const code = readFileSync(codePath, 'utf8');
    const execution = spawnSync(process.execPath, [codePath], { encoding: 'utf8' });
    expect(execution.status).toBe(0);
    const search = spawnSync('rg', ['--line-number', '"version"', path], { encoding: 'utf8' });
    expect(search.status).toBe(0);
    const cases = [
      { name: 'run_terminal_command', input: { command: `node ${codePath}` }, output: { stdout: execution.stdout, exitCode: 0 }, result: execution.stdout.trimEnd(), selector: '[data-ai-terminal-output]' },
      { name: 'run_code', input: { code, language: 'javascript' }, output: { stdout: execution.stdout }, result: execution.stdout, selector: '.ai-code-output pre' },
      { name: 'read_file', input: { path }, output: file, result: file, selector: '.ai-read-lines' },
      { name: 'search_text', input: { query: '"version"', path }, output: search.stdout, result: search.stdout.replace(/\n$/u, ''), selector: '.ai-search-results' },
      { name: 'web_fetch', input: { url: new URL(`file://${path}`).href }, output: file, result: file, selector: '.ai-web-content pre' },
      { name: 'trash_file', input: { path }, state: 'uncertain' as const, output: { path }, result: JSON.stringify({ path }, null, 2), selector: '.ai-io-output pre' },
    ];
    const user = userEvent.setup();
    for (const entry of cases) {
      const tool = { ...node, ...entry };
      const { container, unmount } = render(<AiToolRow node={tool} />);
      await user.click(screen.getByRole('button'));
      if (entry.name === 'run_terminal_command') expect(container.querySelector('.ai-terminal-command-row')).toHaveTextContent(`node ${codePath}`);
      else if (entry.name === 'run_code') {
        expect(container.querySelector('.ai-code-content pre')?.textContent).toBe(code);
        expect(container.querySelectorAll('[data-ai-tool-view="code"] .ai-tool-surface-header')).toHaveLength(1);
        expect(container.querySelector('.ai-code-footer')).toHaveTextContent(locale === 'zh-CN' ? /^成功$/u : /^Succeeded$/u);
      }
      else if (entry.name === 'trash_file') expect(container.querySelector('.ai-io-input')).toBeInTheDocument();
      else expect(container.querySelector('.ai-tool-surface-header')).toBeInTheDocument();
      expect(container.querySelector(entry.selector), entry.name).toBeVisible();
      expect(screen.queryByText(locale === 'zh-CN' ? '查看详情' : 'View details'), entry.name).not.toBeInTheDocument();
      unmount();
    }
  });

  it('shows the exit code when code execution fails after producing output', () => {
    const code = 'throw new Error(process.version)';
    const execution = spawnSync(process.execPath, ['--eval', code], { encoding: 'utf8' });
    expect(execution.status).toBe(1);
    const { container } = render(<AiToolExpandedContent node={{
      ...node,
      name: 'run_code',
      input: { language: 'javascript', code },
      output: { stderr: execution.stderr, exitCode: execution.status },
      state: 'failed',
    }} />);
    expect(container.querySelector('.ai-code-output pre')?.textContent).toBe(execution.stderr);
    expect(container.querySelector('.ai-code-footer')).toHaveTextContent(/^Exit 1$/u);
    expect(container.querySelector('.ai-code-footer svg')).not.toBeInTheDocument();
  });

  it.each(['zh-CN', 'en-US'] as const)('falls back to plain output when a large patch exceeds diff bounds in %s', async locale => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const artifacts = join(process.cwd(), 'artifacts/tests/ai-tool-presentation');
    mkdirSync(artifacts, { recursive: true });
    const directory = mkdtempSync(join(artifacts, 'large-diff-'));
    const before = join(directory, 'before.txt'), after = join(directory, 'after.txt');
    writeFileSync(before, 'Original content\n');
    writeFileSync(after, Array.from({ length: 3000 }, (_, index) => `Changed line ${index}: large patch presentation fixture\n`).join(''));
    const result = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--', before, after], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1); // git diff reports actual differences with exit 1.
    expect(result.stdout.length).toBeGreaterThan(64 * 1024);
    const patchNode = { ...node, name: 'apply_patch', input: { patch: result.stdout }, output: { diff: result.stdout } };
    const { container } = render(<AiToolExpandedContent node={patchNode} />);
    expect(container.querySelector('.ai-diff-block')).toBeNull();
    expect(container.querySelector('[data-ai-tool-view="generic"]')).toHaveClass('ai-read-block');
    expect(container.querySelector('.ai-io-label')).toBeNull();
    expect(container.querySelector('.ai-io-input')).toBeInTheDocument();
    expect(container.querySelector('.ai-io-output pre')?.textContent).toBe(JSON.stringify(patchNode.output, null, 2).slice(0, 64 * 1024) + '\n…');
  });

  it.each(['zh-CN', 'en-US'] as const)('renders generic tool input and output in a single card without IN/OUT labels in %s', async locale => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const execution = spawnSync('git', ['log', '--oneline', '-3'], { encoding: 'utf8' });
    expect(execution.status).toBe(0);
    const { container } = render(<AiToolExpandedContent node={{
      ...node, name: 'git', input: { command: 'git log --oneline -3' }, output: execution.stdout,
    }} />);
    const surface = container.querySelector('[data-ai-tool-view="generic"]');
    expect(surface).toHaveClass('ai-read-block', 'overflow-hidden');
    expect(container.querySelector('.ai-io-label')).toBeNull();
    expect(container.querySelector('.ai-tool-surface-header')).toBeNull();
    expect(screen.queryByText('IN', { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText('OUT', { exact: true })).not.toBeInTheDocument();
    expect(container.querySelector('.ai-io-input')).toHaveClass('max-h-65');
    expect(container.querySelector('.ai-io-input')).toHaveTextContent('git log --oneline -3');
    expect(container.querySelector('.ai-io-output')).toHaveClass('max-h-65');
    expect(container.querySelector('.ai-io-output pre')?.textContent).toBe(execution.stdout);
    expect(container.querySelector('[data-ai-tool-view="generic"] [data-slot="scroll-area-viewport"]')).toHaveStyle({ overflow: 'scroll' });
    expect(container.querySelectorAll('.ai-tool-copy-button')).toHaveLength(2);
    expect(container.querySelector('.ai-io-divider, [data-slot="separator"]')).not.toBeInTheDocument();
  });

  it('renders only populated generic regions while waiting for output or when input is absent', () => {
    const execution = spawnSync('git', ['log', '--oneline', '-3'], { encoding: 'utf8' });
    expect(execution.status).toBe(0);
    const input = { command: 'git log --oneline -3' };
    const { container, rerender } = render(<AiToolExpandedContent node={{
      ...node, name: 'git', input, state: 'running', output: null,
    }} />);
    expect(container.querySelector('.ai-io-input')).toHaveTextContent(input.command);
    expect(container.querySelector('.ai-io-output')).toBeNull();
    expect(container.querySelector('.ai-io-label')).toBeNull();

    rerender(<AiToolExpandedContent node={{ ...node, name: 'git', input, output: execution.stdout }} />);
    expect(container.querySelector('.ai-io-input')).toBeInTheDocument();
    expect(container.querySelector('.ai-io-output pre')?.textContent).toBe(execution.stdout);

    rerender(<AiToolExpandedContent node={{ ...node, name: 'git', input: null, output: execution.stdout }} />);
    expect(container.querySelector('.ai-io-input')).toBeNull();
    expect(container.querySelector('.ai-io-output pre')?.textContent).toBe(execution.stdout);

    rerender(<AiToolExpandedContent node={{ ...node, name: 'git', input: null, output: null }} />);
    expect(container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();
  });

  it.each(['read_file', 'search_text'])('shows every real %s result in a capped scrollable body', name => {
    const path = 'package.json';
    const execution = name === 'search_text' ? spawnSync('rg', ['--line-number', '.', path], { encoding: 'utf8' }) : null;
    if (execution) expect(execution.status).toBe(0);
    const output = execution?.stdout ?? readFileSync(path, 'utf8');
    const { container } = render(<AiToolExpandedContent node={{
      ...node, name, input: { path, query: '.' }, output,
    }} compact />);
    const body = container.querySelector('.ai-read-lines, .ai-search-results');
    expect(body).toHaveClass('max-h-65', 'overflow-auto');
    expect(body).toHaveAttribute('tabindex', '0');
    const rows = container.querySelectorAll('.ai-read-line, .ai-search-result');
    expect(rows).toHaveLength(name === 'read_file' ? output.split('\n').length : output.split('\n').filter(Boolean).length);
    expect(body).not.toHaveTextContent(/… \d+ (lines|results) omitted …/u);
  });

  it('keeps every line of real command output inside the capped transcript', () => {
    const execution = spawnSync('rg', ['--files', '--no-ignore', 'src/components/ai/styles'], { encoding: 'utf8' });
    expect(execution.error).toBeUndefined();
    expect(execution.status).toBe(0);
    const lines = execution.stdout.trimEnd().split('\n');
    expect(lines.length).toBeGreaterThan(8);
    const { container } = render(<AiToolExpandedContent node={{
      ...node, input: { command: 'rg --files --no-ignore src/components/ai/styles' },
      output: { stdout: execution.stdout, exitCode: execution.status },
    }} compact />);
    const transcript = container.querySelector('.ai-terminal-transcript');
    expect(transcript).toHaveClass('max-h-65', 'overflow-hidden');
    expect(transcript?.querySelector('[data-slot="scroll-area-viewport"]')).toHaveStyle({ overflow: 'scroll' });
    expect([...container.querySelectorAll('.ai-block-line')].map(line => line.textContent)).toEqual(lines);
    expect(container.querySelector('.ai-block-fold')).not.toBeInTheDocument();
  });

  it.each(['zh-CN', 'en-US'] as const)('shows a Shell transcript and localized exit code from a real failed command in %s', async locale => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const args = ['show', 'HEAD:__shellspan_missing_file_for_presentation_check__'];
    const execution = spawnSync('git', args, { encoding: 'utf8' });
    expect(execution.error).toBeUndefined();
    expect(execution.status).not.toBe(0);
    const { container } = render(<AiToolExpandedContent node={{
      ...node,
      input: { command: `git ${args.join(' ')}`, cwd: process.cwd() },
      target: { kind: 'local', targetId: hostname(), sessionId: node.sessionId, label: hostname() },
      state: 'failed', summary: execution.stderr, error: execution.stderr,
      output: { stdout: execution.stdout, stderr: execution.stderr, exitCode: execution.status },
    }} />);
    expect(container.querySelector('.ai-terminal-header')).toHaveTextContent('Shell');
    expect(container.querySelector('.ai-terminal-cwd')).not.toBeInTheDocument();
    expect(container.querySelector('.ai-terminal-header')).not.toHaveTextContent(process.cwd());
    expect(container.querySelector('.ai-terminal-header')).not.toHaveTextContent(hostname());
    expect(container.querySelector('.ai-terminal-exit')).toHaveTextContent(
      `${locale === 'zh-CN' ? '退出码' : 'Exit'} ${execution.status}`,
    );
    expect(container.querySelector('[data-ai-terminal-output]')).toHaveTextContent(execution.stderr.trim());
    expect(container.querySelector('[data-ai-terminal-output] .ai-tool-surface-header')).toBeNull();
    expect(container.querySelectorAll('.ai-tool-surface-header')).toHaveLength(1);
    expect(screen.getByRole('button', { name: locale === 'zh-CN' ? '复制输出' : 'Copy output' })).toBeVisible();
    expect(container.querySelector('.ai-terminal-transcript')).toHaveClass('max-h-65', 'overflow-hidden');
    expect(container.querySelector('.ai-terminal-transcript [data-slot="scroll-area-viewport"]')).toHaveAttribute('aria-label', 'Shell');
  });

  it.each(['zh-CN', 'en-US'] as const)('keeps recovered read errors compact and shows one diagnostic when expanded in %s', async locale => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const user = userEvent.setup();
    const failure = capturedRead(false);
    const { container, rerender } = render(<AiToolRow node={failure} />);
    const row = screen.getByRole('button');
    expect(row).not.toHaveTextContent(failure.error!);
    await user.click(row);
    expect(screen.getAllByText(failure.error!)).toHaveLength(1);
    const copy = screen.getByRole('button', { name: locale === 'zh-CN' ? '复制输出' : 'Copy output' });
    expect(copy).toBeVisible();
    expect(container.querySelector('[data-ai-tool-view="error"] .ai-tool-surface-header')).toBeNull();
    expect(screen.queryByText(locale === 'zh-CN' ? '查看错误详情' : 'View error details')).not.toBeInTheDocument();
    expect(copy.closest('[data-ai-copy-region]')).toBe(copy.closest('.ai-tool-content-region'));
    expect(copy.closest('.ai-tool-content-region')).toContainElement(container.querySelector('code'));
    expect(copy).toHaveClass('absolute');
    expect(container.querySelector('[data-ai-tool-view="error"] code')).toHaveTextContent(failure.error!);
    expect(container.querySelector('[data-ai-tool-view="error"] pre')).toHaveClass('ai-content-code', 'px-3.5', 'py-2');
    expect(container.querySelector('[data-ai-tool-view="error"] pre')).toHaveAttribute('tabindex', '0');
    expect(container.querySelector('.ai-read-line')).toBeNull();
    expect(container.querySelector('[data-error]')).toBeInTheDocument();

    rerender(<AiToolRow node={capturedRead(true)} />);
    expect(row).toHaveAttribute('aria-expanded', 'false');
    expect(row).toHaveTextContent(locale === 'zh-CN' ? '重试读取成功' : 'Read retry succeeded');
    expect(container.querySelector('.ai-disclosure-summary')).not.toHaveAttribute('data-error');
    expect(container.querySelector('.ai-state-dot[data-state="failed"]')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(locale === 'zh-CN' ? '读取已恢复' : 'Read recovered');
    row.focus();
    await user.keyboard('{Enter}');
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByText(failure.error!)).toHaveLength(1);
    await user.keyboard('{Enter}');
    expect(row).toHaveAttribute('aria-expanded', 'false');
  });

  it.each(['zh-CN', 'en-US'] as const)('localizes the captured skill tool title in %s', async (locale) => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const nodes = projectAgentChatNodes(skillsCapture as unknown as readonly AgentSessionEvent[]);
    const skill = nodes.flatMap((item) => item.kind === 'turnProcess' ? item.children : [])
      .find((item): item is AiConversationNodeOf<'tool'> => item.kind === 'tool' && item.name === 'skill');
    expect(skill).toBeDefined();
    render(<AiToolRow node={skill!} />);
    const title = locale === 'zh-CN' ? '加载技能' : 'Load Skill';
    expect(screen.getByText(title)).toBeVisible();
    expect(screen.getByRole('button', { name: new RegExp(`^${title}:`) })).toBeVisible();
    if (locale === 'zh-CN') expect(screen.queryByText('Load Skill')).not.toBeInTheDocument();
  });

  it.each(['zh-CN', 'en-US'] as const)('localizes the propose_skill tool title in %s', async (locale) => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const proposeNode: AiConversationNodeOf<'tool'> = {
      ...node,
      name: 'propose_skill',
      nativeName: 'propose_skill',
      title: 'Propose skill',
      summary: 'Troubleshoot Nginx 502 errors',
      state: 'succeeded',
    };
    render(<AiToolRow node={proposeNode} />);
    const title = locale === 'zh-CN' ? '起草技能' : 'Propose Skill';
    expect(screen.getByText(title)).toBeVisible();
    expect(screen.getByRole('button', { name: new RegExp(`^${title}:`) })).toBeVisible();
    if (locale === 'zh-CN') expect(screen.queryByText('Propose skill')).not.toBeInTheDocument();
  });

  it.each(['zh-CN', 'en-US'] as const)('shows system-trash recovery without promising in-app undo in %s', async (locale) => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const trashNode: AiConversationNodeOf<'tool'> = {
      ...node, name: 'trash_file', effect: 'destructive',
      input: { path: 'old-config.json' },
      output: { path: 'old-config.json', trashed: true, recovery: 'systemTrash' },
    };
    render(<AiToolRow node={trashNode} />);
    const label = locale === 'zh-CN' ? '移入系统回收站' : 'Move to system trash';
    const row = screen.getByRole('button', { name: new RegExp(label) });
    expect(row).toHaveTextContent('old-config.json');
    await userEvent.setup().click(row);
    expect(screen.getByText(locale === 'zh-CN'
      ? '已移入系统回收站。请在系统回收站中恢复；当前不支持应用内一键撤销。'
      : 'Moved to the system trash. Restore it there; in-app undo is not available.')).toBeVisible();
    const trashSurface = document.querySelector('[data-ai-tool-view="trash"]');
    expect(trashSurface).toHaveClass('ai-read-block', 'my-1', 'ml-1', 'min-w-0', 'max-w-[calc(100%-4px)]');
    expect(trashSurface?.querySelector('[role="note"]')).toBeInTheDocument();
    expect(trashSurface?.querySelector('svg')).toBeNull();
    expect(screen.queryByRole('button', { name: /撤销删除|Undo deletion/u })).not.toBeInTheDocument();
  });

  it('does not report recovery success when trashing fails', () => {
    render(<AiToolExpandedContent node={{ ...node, name: 'trash_file', state: 'failed', output: 'trash unavailable', error: 'trash unavailable' }} />);
    expect(screen.queryByText(/Moved to the system trash/u)).not.toBeInTheDocument();
    expect(screen.getByText('trash unavailable')).toBeVisible();
  });

  it('explains a protected operation denial while retaining the original diagnostic', async () => {
    const error = 'AGENT_CRITICAL_OPERATION_DENIED: protected system resource';
    render(<AiToolRow node={{ ...node, state: 'failed', error, output: error }} />);
    const row = screen.getByRole('button', { name: /Not executed: this action affects protected system resources/u });
    expect(row).not.toHaveTextContent('AGENT_CRITICAL_OPERATION_DENIED');
    await userEvent.setup().click(row);
    expect(screen.getByText(error)).toBeVisible();
  });

  it.each(['zh-CN', 'en-US'] as const)('explains the captured HTTP/SSH timeout without claiming a service outage in %s', async locale => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const diagnostic = 'Target loopback HTTP request exceeded its total deadline; target loopback SSH transport exceeded its total deadline';
    const probe: AiConversationNodeOf<'tool'> = {
      ...node, name: 'probe_http', state: 'failed', summary: diagnostic,
      input: { method: 'get', port: 80, path: '/' }, output: diagnostic, error: null,
    };
    const { container } = render(<AiToolRow node={probe} />);
    const row = screen.getByRole('button', { name: locale === 'zh-CN'
      ? 'HTTP 检查: HTTP 健康检查超时' : 'HTTP check: HTTP health check timed out' });
    expect(row).not.toHaveTextContent('total deadline');
    expect(container.querySelector('[data-tool-state="failed"]')).toBeInTheDocument();
    row.focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(locale === 'zh-CN'
      ? 'SSH 探测通道超时，暂时无法确认 HTTP 服务响应。请结合服务状态和主机本地检查结果判断。'
      : 'The SSH probe transport timed out; the HTTP response remains unverified. Check the service status and results from a check on the host.')).toBeVisible();
    expect(screen.getByText(diagnostic)).toBeVisible();
  });

  it('keeps a non-timeout HTTP failure intact and preserves successful responses', () => {
    const error = 'failed to open SSH channel: administratively prohibited';
    const { rerender } = render(<AiToolExpandedContent node={{ ...node, name: 'probe_http', state: 'failed', summary: error, error, output: error }} />);
    expect(screen.queryByText('HTTP health check timed out')).not.toBeInTheDocument();
    rerender(<AiToolExpandedContent node={{ ...node, name: 'probe_http', output: { status: 503, body: 'Service Unavailable' } }} />);
    expect(screen.getByText('Service Unavailable')).toBeVisible();
    expect(screen.queryByText(/remains unverified/u)).not.toBeInTheDocument();
  });

  it('explains a changed automatic review without implying a shell fallback', () => {
    const error = 'AUTO_REVIEW_CHANGED: reviewed root identity changed';
    render(<AiToolRow node={{ ...node, state: 'failed', error, output: error }} />);
    expect(screen.getByRole('button', { name: /no ordinary shell fallback was run/u })).toBeVisible();
  });
  it.each([
    { locale: 'zh-CN' as const, label: '查看详情', copyCommand: '复制命令', copyOutput: '复制输出' },
    { locale: 'en-US' as const, label: 'View details', copyCommand: 'Copy command', copyOutput: 'Copy output' },
  ])('keeps completed command output inline without the details action in $locale', async ({ locale, label, copyCommand, copyOutput }) => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const execution = spawnSync('git', ['--version'], { encoding: 'utf8' });
    expect(execution.status).toBe(0);
    const result = {
      ...node,
      input: { command: 'git --version', description: 'Report the Git version' },
      output: { execution: 'completed', stdout: execution.stdout, exitCode: execution.status },
    };
    render(<AiToolRow node={result} />);
    const user = userEvent.setup();
    const row = screen.getByRole('button');
    row.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('git --version')).toBeVisible();
    expect(screen.getByText(execution.stdout.trim())).toBeVisible();
    expect(screen.getByRole('button', { name: copyCommand })).toBeVisible();
    expect(screen.getByRole('button', { name: copyOutput })).toBeVisible();
    expect(screen.queryByText(label)).not.toBeInTheDocument();
  });

  it.each(['zh-CN', 'en-US'] as const)('explains rejected historical input with structured output in %s', async (locale) => {
    await initI18n(locale);
    useAppStore.setState({ locale });
    const diagnostic = 'ephemeralInputUnavailable: no input was executed; historical input is unavailable.';
    // Rejected tool results carry their diagnostic in summary; their output is
    // the structured receipt and the projected error field is null.
    const receipt = {
      code: 'ephemeralInputUnavailable', executed: false,
      recoveryAction: 'readCurrentStateAndReconstructInput', retryable: false,
    };
    const rejected: AiConversationNodeOf<'tool'> = {
      ...node, state: 'rejected', error: null, summary: diagnostic, output: receipt,
    };
    render(<AiToolRow node={rejected} />);
    const row = screen.getByRole('button', { name: locale === 'zh-CN'
      ? /未执行：Agent 使用了已省略的历史输入，需要重新生成命令。/u
      : /Not executed: the Agent used omitted historical input/u });
    expect(row).not.toHaveTextContent('ephemeralInputUnavailable');
    expect(row).not.toHaveTextContent('{');
    await userEvent.setup().click(row);
    expect(screen.getByText(diagnostic)).toBeInTheDocument();
    expect(screen.queryByText(/"code": "ephemeralInputUnavailable"/u)).not.toBeInTheDocument();
  });

  it('shows update_plan as a localized task plan with a list icon', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    const planNode: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:plan',
      callId: 'plan',
      name: 'update_plan',
      title: 'Update task plan',
      summary: 'Updated task plan: 2 pending, 1 in progress',
      input: { steps: [] },
    };

    expect(classifyAiTool('update_plan')).toBe('plan');
    expect(classifyAiTool('provider.tool', 'update_plan')).toBe('plan');
    const { container } = render(<AiToolRow node={planNode} />);
    expect(container.querySelector('[data-tool-variant="plan"]')).toBeInTheDocument();
    expect(container.querySelector('.lucide-list-todo')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^更新任务计划:/u })).toBeInTheDocument();
    const summary = container.querySelector('.ai-disclosure-summary');
    expect(summary).toHaveTextContent('1 进行中 · 2 待处理');
    expect(summary).toHaveClass('truncate');
    expect(summary).not.toHaveClass('line-clamp-2');
    await userEvent.setup().click(screen.getByRole('button', { name: /^更新任务计划:/u }));
    expect(summary).not.toHaveClass('truncate');
    expect(summary).toHaveClass('whitespace-normal');
    expect(summary).not.toHaveClass('whitespace-pre-wrap', 'overflow-auto');
  });

  it('localizes update_plan step counts and prefers explanation when provided', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    const stepsInput = {
      steps: [
        { step: 'Inspect logs', status: 'in_progress' },
        { step: 'Confirm scope', status: 'pending' },
        { step: 'Clean logs', status: 'pending' },
        { step: 'Verify disk', status: 'pending' },
      ],
    };
    const stepsNode: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:plan-steps',
      callId: 'plan-steps',
      name: 'update_plan',
      title: 'Update task plan',
      summary: 'Updated task plan: 3 pending, 1 in progress, 0 completed, 0 blocked, 0 failed (version 1)',
      input: stepsInput,
    };

    const { container, rerender } = render(<AiToolRow node={stepsNode} />);
    expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('1 进行中 · 3 待处理');

    rerender(
      <AiToolRow
        node={{
          ...stepsNode,
          input: { ...stepsInput, explanation: '先检查磁盘与日志现状' },
        }}
      />,
    );
    expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('先检查磁盘与日志现状');
  });

  it('limits command input to two lines and expands it with one click', async () => {
    const user = userEvent.setup();
    const { container } = render(<AiToolExpandedContent node={node} compact />);
    const toggle = screen.getByRole('button', { name: 'Show full command' });

    expect(toggle).toHaveTextContent(command);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle.firstElementChild).toHaveClass('line-clamp-2');
    expect(container.querySelector('.ai-terminal-command')).toBe(toggle);
    const commandTitle = toggle.closest('.ai-content-title');
    expect(commandTitle).toHaveClass('ai-tool-scroll-area');
    expect(commandTitle).toHaveAttribute('data-slot', 'scroll-area');
    expect(commandTitle?.querySelector('[data-slot="scroll-area-viewport"]')).toContainElement(toggle);
    const header = container.querySelector('.ai-terminal-header');
    const stateDot = header?.querySelector('.ai-state-dot');
    expect(header).toHaveTextContent('Shell');
    expect(header).toHaveClass('items-center');
    expect(header).not.toContainElement(toggle);
    expect(stateDot).not.toBeInTheDocument();
    expect(container.querySelector('.ai-terminal-prompt')).toHaveTextContent('$');
    expect(container.querySelector('.ai-terminal-command-row')).toHaveClass('py-1');
    expect(container.querySelector('.ai-terminal-command-row')).not.toHaveClass('pb-3');
    expect(container.querySelector('.ai-terminal-output')).toContainElement(toggle);

    await user.click(toggle);
    expect(screen.getByRole('button', { name: 'Collapse command' })).toHaveAttribute('aria-expanded', 'true');
    expect(toggle.firstElementChild).toHaveClass('block');
    expect(toggle.firstElementChild).not.toHaveClass('line-clamp-2');
    expect(commandTitle).toHaveClass('max-h-[6lh]');
    expect(commandTitle).not.toHaveClass('overflow-auto');
    expect(header).toHaveClass('items-center');

    await user.click(toggle);
    expect(screen.getByRole('button', { name: 'Show full command' })).toHaveAttribute('aria-expanded', 'false');
    expect(toggle.firstElementChild).toHaveClass('line-clamp-2');
    expect(header).toHaveClass('items-center');
  });

  it('provides separate command and output copy icons, including while running', () => {
    const { container, rerender } = render(<AiToolExpandedContent node={node} compact />);
    const commandCopy = screen.getByRole('button', { name: 'Copy command' });
    const outputCopy = screen.getByRole('button', { name: 'Copy output' });
    expect(commandCopy.closest('.ai-tool-content-region')).toContainElement(container.querySelector('.ai-terminal-command-row'));
    expect(outputCopy.closest('[data-ai-terminal-output]')).toBeInTheDocument();
    expect(commandCopy.closest('[data-ai-copy-region]')).not.toBe(outputCopy.closest('[data-ai-copy-region]'));
    expect(commandCopy.querySelector('svg')).toBeInTheDocument();
    expect(outputCopy.querySelector('svg')).toBeInTheDocument();
    rerender(<AiToolExpandedContent node={node} showCopyActions={false} />);
    expect(container.querySelector('.ai-tool-copy-button')).not.toBeInTheDocument();
    rerender(<AiToolExpandedContent node={{ ...node, state: 'running' }} />);
    expect(screen.getByRole('button', { name: 'Copy command' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy output' })).toBeInTheDocument();
    rerender(<AiToolExpandedContent node={{ ...node, state: 'running', output: null }} />);
    expect(screen.getByRole('button', { name: 'Copy command' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy output' })).not.toBeInTheDocument();
    expect(screen.queryByText('No output')).not.toBeInTheDocument();
  });

  it.each(['read_file'])('keeps only the %s output copy action in the content region', (name) => {
    const input = { path: 'package.json' };
    const output = readFileSync(input.path, 'utf8');
    const { container, rerender } = render(<AiToolExpandedContent node={{ ...node, name, input, output }} compact />);
    const copy = screen.getByRole('button', { name: 'Copy output' });
    expect(screen.queryByRole('button', { name: 'Copy input' })).not.toBeInTheDocument();
    expect(container.querySelectorAll('.ai-tool-copy-button')).toHaveLength(1);
    expect(copy.closest('.ai-tool-surface-header')).not.toBeInTheDocument();
    expect(copy.parentElement).toHaveAttribute('data-ai-copy-region');
    expect(copy.parentElement).toHaveClass('relative');
    expect(container.querySelectorAll('.ai-tool-surface-header')).toHaveLength(1);
    expect(container.querySelector('.ai-tool-surface-header')).toHaveClass('ai-content-header', 'min-h-6', 'px-3.5');
    expect(screen.queryByText('OUT', { exact: true })).not.toBeInTheDocument();
    expect([...container.querySelectorAll('.ai-read-line > span:last-child')].map(line => line.textContent)).toEqual(output.split('\n').map(line => line || '\u00a0'));
    expect(screen.queryByRole('button', { name: 'Copy command' })).not.toBeInTheDocument();

    rerender(<AiToolExpandedContent node={{ ...node, name }} showCopyActions={false} />);
    expect(container.querySelector('.ai-tool-copy-button')).not.toBeInTheDocument();
    rerender(<AiToolExpandedContent node={{ ...node, name, output: '' }} />);
    expect(screen.queryByRole('button', { name: 'Copy output' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy input' })).not.toBeInTheDocument();
    rerender(<AiToolExpandedContent node={{ ...node, name, state: 'running' }} />);
    expect(screen.getByRole('button', { name: 'Copy output' })).toBeInTheDocument();
    rerender(<AiToolExpandedContent node={{ ...node, name, input: null, output: null }} />);
    expect(container.querySelector('.ai-tool-copy-button')).not.toBeInTheDocument();
  });

  it('keeps diff headers outside the horizontal scrolling body and shows changes inline', async () => {
    const path = 'src/components/ai/workspace/ai-tool-presentation.tsx';
    // Use a real Git diff of owned files, without depending on repository
    // discovery, commit objects or the caller's mutable working tree.
    const parent = join(process.cwd(), 'artifacts/tests/ai-tool-diff');
    mkdirSync(parent, { recursive: true });
    const directory = mkdtempSync(join(parent, 'case-'));
    const before = join(directory, 'before.tsx'), after = join(directory, 'after.tsx');
    const source = readFileSync(path, 'utf8');
    writeFileSync(before, source); writeFileSync(after, source + '\n// owned diff fixture\n');
    const result = spawnSync('git', ['diff', '--no-index', '--unified=20', '--', before, after], { encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1); // Git reports an actual difference with exit 1.
    expect(result.stdout).not.toBe('');
    const patchNode = { ...node, name: 'apply_patch', input: { patch: result.stdout }, output: { diff: result.stdout } };
    const { container } = render(<AiToolRow node={patchNode} />);
    await userEvent.setup().click(screen.getByRole('button'));
    expect(screen.queryByText('View details')).not.toBeInTheDocument();
    const viewport = container.querySelector('.ai-diff-block [data-slot="scroll-area-viewport"]');
    expect(viewport?.closest('.ai-diff-content')).toHaveClass('max-h-65');
    for (const body of container.querySelectorAll('.ai-diff-body')) {
      expect(body.closest('[data-slot="scroll-area-viewport"]')).not.toContainElement(body.closest('section')?.querySelector('.ai-tool-surface-header') ?? null);
    }
    expect(container.querySelectorAll('.ai-diff-body').length).toBeGreaterThan(0);
    const titles = [...container.querySelectorAll('.ai-diff-block .ai-content-title')].map(title => title.textContent);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('omits stored output actions and header input copy buttons on expanded tool rows while preserving horizontal read scrolling', async () => {
    const user = userEvent.setup();
    const onOpenStoredOutput = vi.fn();
    const read = capturedRead(true);
    const { rerender } = render(<AiToolRow node={read} onOpenStoredOutput={onOpenStoredOutput} />);

    await user.click(screen.getByRole('button'));
    expect(screen.queryByRole('button', { name: `Open details for ${read.name}` })).not.toBeInTheDocument();
    expect(screen.queryByText('View details')).not.toBeInTheDocument();

    const storedArtifactId = `artifact-${'a'.repeat(32)}`;
    const storedNode: AiConversationNodeOf<'tool'> = {
      ...node,
      name: 'http_probe',
      output: { artifactRef: storedArtifactId, readWith: 'read_tool_result', status: 200, truncated: true },
    };
    rerender(<AiToolRow node={storedNode} onOpenStoredOutput={onOpenStoredOutput} />);
    await user.click(screen.getByRole('button', { name: /^Web:/u }));
    expect(screen.queryByRole('button', { name: 'View saved output' })).not.toBeInTheDocument();

    const storedTerminalNode: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:stored-terminal',
      name: 'run_terminal_command',
      input: { command: 'find /root -type f' },
      output: {
        artifactRef: storedArtifactId,
        readWith: 'read_tool_result',
        channel: 'terminal',
        execution: 'completed',
        exitCode: 0,
        stdout: '',
        stderr: '',
        combinedOutput: '=== CWD: /root ===\n23019431 pyi 9150',
        truncated: true,
      },
    };
    rerender(<AiToolRow node={storedTerminalNode} onOpenStoredOutput={onOpenStoredOutput} />);
    expect(screen.queryByRole('button', { name: 'View saved output' })).not.toBeInTheDocument();
    expect(screen.getByText(/=== CWD: \/root ===/u)).toBeInTheDocument();
    expect(screen.queryByText('No output')).not.toBeInTheDocument();

    const storedReadNode: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:stored-read',
      name: 'read_tool_result',
      summary: 'Read stored tool result range',
      input: { artifactId: storedArtifactId, offset: 0 },
      output: {
        artifactRef: storedArtifactId,
        hasMore: true,
        nextOffset: 8192,
        readWith: 'read_tool_result',
        sha256: 'a'.repeat(64),
        sizeBytes: 8514,
        truncated: true,
      },
    };
    const { container: readContainer } = render(<AiToolRow node={storedReadNode} onOpenStoredOutput={onOpenStoredOutput} />);
    await user.click(readContainer.querySelector('.ai-tool-row')!);
    const readHeader = readContainer.querySelector('.ai-read-block .ai-tool-surface-header');
    expect(readHeader).not.toBeNull();
    expect(readHeader?.querySelectorAll('button')).toHaveLength(0);
    const readLines = readContainer.querySelector('.ai-read-lines');
    expect(readLines).toHaveClass('overflow-auto', 'overscroll-x-contain', 'pr-0');
    const firstReadLine = readContainer.querySelector('.ai-read-line');
    expect(firstReadLine).toHaveClass('w-max', 'min-w-full', 'pr-3.5', 'first:pr-12');
    expect(readContainer.querySelectorAll('.ai-read-block .ai-tool-copy-button')).toHaveLength(1);
  });

  it('retains the target summary and shows an inline status label when a tool is rejected or fails without a localized error message', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    const rejectedCommand: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:rejected-cmd',
      name: 'run_command',
      state: 'rejected',
      input: { command: 'ss -ltnp | grep 18999' },
      summary: 'TERMINAL_JOB_OWNER_MISMATCH',
      error: 'TERMINAL_JOB_OWNER_MISMATCH',
      output: null,
    };
    const { container, rerender } = render(<AiToolRow node={rejectedCommand} />);
    expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('ss -ltnp | grep 18999');
    expect(container.querySelector('.ai-tool-meta')).toHaveTextContent('已拒绝');

    const failedRead: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:failed-read',
      name: 'read_file',
      state: 'failed',
      input: { path: '/proc/net/tcp' },
      summary: 'permission denied',
      error: 'permission denied',
      output: null,
    };
    rerender(<AiToolRow node={failedRead} />);
    expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('/proc/net/tcp');
    expect(container.querySelector('.ai-tool-meta')).toHaveTextContent('失败');
  });

  it.each(['zh-CN', 'en-US'] as const)('renders friendly read surfaces instead of raw protocol JSON in %s', async (locale) => {
    useAppStore.setState({ locale });
    await initI18n(locale);

    const { container, rerender } = render(<AiToolExpandedContent node={{
      ...node,
      name: 'read_file',
      input: { path: 'empty.txt', encoding: 'utf8' },
      output: { path: 'empty.txt', encoding: 'utf8', byteLength: 0, sha256: 'e3b0', content: '', untrusted: true },
    }} />);
    expect(container.querySelector('[data-ai-read-empty]')).toHaveTextContent(locale === 'zh-CN' ? '空文件' : 'Empty file');
    expect(container.textContent).not.toContain('"byteLength"');
    expect(screen.queryByRole('button', { name: locale === 'zh-CN' ? '复制输出' : 'Copy output' })).not.toBeInTheDocument();

    rerender(<AiToolExpandedContent node={{
      ...node,
      name: 'read_file',
      input: { path: 'blank.txt', encoding: 'utf8' },
      output: { path: 'blank.txt', encoding: 'utf8', byteLength: 4, content: '   \n', untrusted: true },
    }} />);
    expect(container.querySelectorAll('.ai-read-line')).toHaveLength(2);
    expect(container.textContent).not.toContain('"byteLength"');

    rerender(<AiToolExpandedContent node={{
      ...node,
      name: 'read_file',
      input: { path: 'archive.bin', encoding: 'metadataOnly' },
      output: { path: 'archive.bin', encoding: 'metadataOnly', byteLength: 2048, isBinary: true, content: null, permissions: '0644' },
    }} />);
    expect(container.querySelector('[data-ai-read-metadata]')).toHaveTextContent(
      locale === 'zh-CN' ? '仅读取元信息 · 2.0 KB · 二进制 · 0644' : 'Metadata only · 2.0 KB · Binary · 0644',
    );
    expect(container.querySelector('[data-ai-tool-view="read"] .ai-tool-surface-header')).not.toBeInTheDocument();
    expect(container.querySelector('[data-ai-read-metadata]')).toHaveClass('pt-3');
    expect(container.textContent).not.toContain('"encoding"');

    rerender(<AiToolExpandedContent node={{
      ...node,
      name: 'list_directory',
      input: { path: 'src' },
      output: {
        path: 'src',
        entries: [
          { name: 'components', path: 'src/components', kind: 'directory', sensitive: false },
          { name: 'App.tsx', path: 'src/App.tsx', kind: 'file', byteLength: 1024, sensitive: false },
        ],
      },
    }} />);
    expect([...container.querySelectorAll('.ai-read-line > span:last-child')].map((line) => line.textContent))
      .toEqual(['components/', 'App.tsx']);
    expect(container.textContent).not.toContain('"sensitive"');

    rerender(<AiToolExpandedContent node={{
      ...node,
      name: 'list_directory',
      input: { path: 'empty-dir' },
      output: { path: 'empty-dir', entries: [] },
    }} />);
    expect(container.querySelector('[data-ai-read-empty]')).toHaveTextContent(locale === 'zh-CN' ? '空目录' : 'Empty directory');

    rerender(<AiToolExpandedContent node={{
      ...node,
      name: 'read_file',
      state: 'running',
      input: { path: 'agent_test_demo.txt' },
      output: null,
    }} />);
    expect(container.querySelector('[data-ai-read-empty]')).toHaveTextContent(locale === 'zh-CN' ? '正在读取…' : 'Reading…');
  });

  it('aligns expanded tool group rail under the leading icon instead of a 22px offset', async () => {
    await initI18n('en-US');
    const user = userEvent.setup();
    const tools: AiConversationNodeOf<'tool'>[] = [
      { ...node, key: 'tool:read-1', callId: 'read-1', name: 'read_file', input: { path: '/etc/nginx/nginx.conf' }, output: { content: 'a' } },
      { ...node, key: 'tool:read-2', callId: 'read-2', name: 'read_file', input: { path: '/etc/nginx/site.conf' }, output: { content: 'b' } },
    ];
    const { container } = render(<AiToolGroupRow tools={tools} />);
    await user.click(container.querySelector('.ai-tool-row')!);
    const groupBody = container.querySelector('.ai-tool-group-body');
    expect(groupBody).toHaveClass('ml-2', 'max-w-[calc(100%-8px)]');
    expect(groupBody).not.toHaveClass('ml-[22px]', 'max-w-[calc(100%-22px)]');
  });

  it('shows preparation validation failures as failed while keeping policy and approval rejections as rejected', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');

    const preparationFailure: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:prep-fail',
      name: 'write_file',
      state: 'rejected',
      input: { path: '/workspace/src/store.js', content: 'export const x = 1;\n' },
      summary: 'write_file digest precondition failed (expected aaa, actual bbb)',
      error: null,
      output: {
        code: 'TOOL_PREPARATION_REJECTED',
        phase: 'preparation',
        execution: 'notStarted',
        executed: false,
      },
    };
    const { container, rerender } = render(<AiToolRow node={preparationFailure} />);
    expect(container.querySelector('.ai-tool-meta')).toHaveTextContent('失败');
    expect(container.querySelector('.ai-tool-meta')).not.toHaveTextContent('已拒绝');
    expect(container.querySelector('.ai-tool-diff-stat')).toBeNull();
    expect(toolDiffPreview(preparationFailure)).toBeNull();

    const expandedRejected = render(<AiToolExpandedContent node={preparationFailure} />);
    expect(expandedRejected.container.querySelector('[data-ai-tool-view="diff"]')).toBeNull();
    expect(expandedRejected.container).toHaveTextContent('write_file digest precondition failed');
    expandedRejected.unmount();

    const recoveredWrite: AiConversationNodeOf<'tool'> = {
      ...preparationFailure,
      recoveredByToolKey: 'tool:write-2',
    };
    rerender(<AiToolRow node={recoveredWrite} />);
    expect(container.querySelector('.ai-state-dot[data-state="failed"]')).toBeNull();
    expect(container.querySelector('.ai-tool-diff-stat')).toBeNull();
    expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('store.js · 首次未执行，已修正参数重试成功');

    const policyDenial: AiConversationNodeOf<'tool'> = {
      ...preparationFailure,
      key: 'tool:policy-denied',
      summary: 'Local symlink traversal is denied',
    };
    rerender(<AiToolRow node={policyDenial} />);
    expect(container.querySelector('.ai-tool-meta')).toHaveTextContent('已拒绝');

    const structuredPolicyDenial: AiConversationNodeOf<'tool'> = {
      ...preparationFailure,
      key: 'tool:sandbox-policy-denied',
      summary: 'SANDBOX_READ_ONLY: read-only SSH sandbox',
      output: {
        ...preparationFailure.output as Record<string, unknown>,
        policyDenied: true,
        recoveryAction: 'doNotRetryPolicyDeniedAction',
      },
    };
    rerender(<AiToolRow node={structuredPolicyDenial} />);
    expect(container.querySelector('.ai-tool-meta')).toHaveTextContent('已拒绝');

    const approvalRejection: AiConversationNodeOf<'tool'> = {
      ...preparationFailure,
      key: 'tool:approval-rejected',
      approval: {
        approvalId: 'apr-1',
        requestId: 'req-1',
        status: 'rejected',
        risk: 'stateChange',
        prompt: 'Write file?',
        reason: 'userDenied',
        expiresAtUnixMs: null,
      },
    };
    rerender(<AiToolRow node={approvalRejection} />);
    expect(container.querySelector('.ai-tool-meta')).toHaveTextContent('已拒绝');
  });

  it.each(['zh-CN', 'en-US'] as const)('localizes failed ask_user_question rows as Question instead of generic tool in %s', async (locale) => {
    useAppStore.setState({ locale });
    await initI18n(locale);

    const failedQuestion: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:failed-question',
      name: 'ask_user_question',
      state: 'failed',
      summary: 'decision_key and decision_context must be supplied together',
      error: null,
      output: null,
    };
    const { container } = render(<AiToolRow node={failedQuestion} />);
    expect(container.querySelector('.ai-disclosure-title')).toHaveTextContent(locale === 'zh-CN' ? '提问' : 'Question');
    expect(container.querySelector('.ai-tool-meta')).toHaveTextContent(locale === 'zh-CN' ? '失败' : 'Failed');
  });

  it('renders structured search_text matches cleanly without dumping raw protocol JSON', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');

    const structuredSearch: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:structured-search',
      name: 'search_text',
      input: { query: 'd01.lis-china.com' },
      output: {
        rootPath: '/Users/zhengbiwen/.shellspan',
        matches: [
          {
            path: '/Users/zhengbiwen/.shellspan/logs/backend.log',
            line: 192,
            column: 93,
            preview: '[2026-12-16][16:35:32][INFO] SFTP pool connection inserted xhlis@d01.lis-china.com:22',
            sensitive: true,
          },
          {
            path: '/Users/zhengbiwen/.shellspan/logs/ssh.log',
            line: 45,
            column: 12,
            preview: 'Connected to d01.lis-china.com',
            sensitive: false,
          },
        ],
        nextCursor: 'cursor-1',
        truncated: true,
        sensitive: true,
        untrusted: true,
      },
    };

    const { container, rerender } = render(<AiToolRow node={structuredSearch} />);
    const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement;
    await userEvent.setup().click(trigger);

    const searchView = container.querySelector('[data-ai-tool-view="search"]');
    expect(searchView).not.toBeNull();
    expect(searchView?.querySelectorAll('.ai-search-result')).toHaveLength(2);
    expect(searchView?.textContent).toContain('logs/backend.log');
    expect(searchView?.textContent).toContain(':192');
    expect(searchView?.textContent).toContain('SFTP pool connection inserted');
    expect(searchView?.querySelector('mark')).toHaveTextContent('d01.lis-china.com');
    expect(searchView?.querySelector('[data-search-truncated]')).toHaveTextContent('仅显示前 2 条匹配');
    expect(searchView?.textContent).not.toContain('"matches"');
    expect(searchView?.textContent).not.toContain('"sensitive"');
    expect(searchView?.textContent).not.toContain('"column"');
    expect(searchView?.textContent).not.toContain('cursor-1');
    expect(toolOutputForCopy(structuredSearch)).toBe(
      '/Users/zhengbiwen/.shellspan/logs/backend.log:192: [2026-12-16][16:35:32][INFO] SFTP pool connection inserted xhlis@d01.lis-china.com:22\n/Users/zhengbiwen/.shellspan/logs/ssh.log:45: Connected to d01.lis-china.com',
    );

    const emptySearch: AiConversationNodeOf<'tool'> = {
      ...structuredSearch,
      key: 'tool:structured-search-empty',
      output: {
        rootPath: '/Users/zhengbiwen/.shellspan',
        matches: [],
        truncated: false,
        sensitive: false,
        untrusted: true,
      },
    };
    rerender(<AiToolRow node={emptySearch} />);
    expect(container.querySelector('[data-search-empty]')).toHaveTextContent('未找到匹配项');
    expect(container.textContent).not.toContain('"matches"');
    expect(toolOutputForCopy(emptySearch)).toBe('');
  });

  it('renders diagnostic tools (inspect_host, inspect_service, query_logs, diagnose_endpoint) as structured readable views', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    try {
      const user = userEvent.setup();
      const hostNode: AiConversationNodeOf<'tool'> = {
        ...node,
        key: 'tool:inspect-host',
        name: 'inspect_host',
        nativeName: 'inspect_host',
        title: null,
        summary: 'Collected host telemetry',
        input: { fields: ['system', 'cpu', 'memory', 'disk', 'capabilities'] },
        output: {
          schemaVersion: 1,
          collectedAtUnixMs: 1797470000000,
          targetId: 'remote-prod-hk',
          truncated: false,
          status: 'ok',
          data: {
            observations: {
              system: { status: 'ok', data: { hostname: 'prod-hk-01', os: 'Linux', release: '6.6.0', architecture: 'x86_64' }, durationMs: 2 },
              cpu: { status: 'ok', data: { logicalCount: 8, loadAverage1m5m15m: [0.42, 0.35, 0.28], limitations: ['load note'] }, durationMs: 1 },
              memory: { status: 'ok', data: { totalBytes: 16 * 1024 ** 3, availableBytes: 10.5 * 1024 ** 3 }, durationMs: 1 },
              disk: { status: 'ok', data: { path: '/', totalBytes: 200 * 1024 ** 3, usedBytes: 84 * 1024 ** 3, availableBytes: 116 * 1024 ** 3 }, durationMs: 1 },
              capabilities: { status: 'ok', data: { commands: { systemctl: true, docker: true, nginx: false } }, durationMs: 2 },
            },
          },
        },
      };
      const serviceNode: AiConversationNodeOf<'tool'> = {
        ...node,
        key: 'tool:inspect-service',
        name: 'inspect_service',
        nativeName: 'inspect_service',
        title: null,
        summary: 'Collected service telemetry',
        input: { service: 'nginx.service' },
        output: {
          schemaVersion: 1,
          status: 'ok',
          data: {
            manager: 'systemd',
            service: 'nginx.service',
            properties: {
              ActiveState: 'active',
              SubState: 'running',
              LoadState: 'loaded',
              Result: 'success',
              MainPID: 1482,
              NRestarts: 0,
              Type: 'forking',
            },
            consistency: 'single systemctl query',
            limitations: ['unit state only'],
          },
        },
      };
      const logsNode: AiConversationNodeOf<'tool'> = {
        ...node,
        key: 'tool:query-logs',
        name: 'query_logs',
        nativeName: 'query_logs',
        title: null,
        summary: 'Collected logs',
        input: { service: 'nginx.service', keyword: '502' },
        output: {
          schemaVersion: 1,
          status: 'ok',
          data: {
            source: 'systemdJournal',
            service: 'nginx.service',
            entries: [
              { timestampUnixUs: 1797470100000000, bootId: 'boot-1', priority: '3', source: 'nginx.service', message: 'upstream prematurely closed connection (502)', messageTruncated: false },
            ],
            scannedRecords: 400,
            nextCursor: 'cursor-secret',
            hasMore: true,
            truncated: true,
          },
        },
      };
      const endpointNode: AiConversationNodeOf<'tool'> = {
        ...node,
        key: 'tool:diagnose-endpoint',
        name: 'diagnose_endpoint',
        nativeName: 'diagnose_endpoint',
        title: null,
        summary: 'Endpoint diagnosed',
        input: { host: 'api.example.com', port: 443, protocol: 'https', path: '/health' },
        output: {
          schemaVersion: 1,
          status: 'ok',
          data: {
            host: 'api.example.com',
            port: 443,
            protocol: 'https',
            vantagePoint: 'frozenTarget',
            stages: {
              dns: { status: 'ok', addresses: ['203.0.113.10'], durationMs: 8 },
              tcp: { status: 'ok', attempts: [{ address: '203.0.113.10', status: 'ok', durationMs: 14 }] },
              tls: { status: 'ok', verified: true, version: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384', daysRemaining: 62.4, durationMs: 23 },
              http: { status: 'ok', statusCode: 200, method: 'HEAD', contentType: 'application/json; charset=utf-8', durationMs: 19 },
            },
            limitations: ['sampled one address'],
          },
        },
      };

      const { container } = render(
        <div>
          <AiToolRow node={hostNode} />
          <AiToolRow node={serviceNode} />
          <AiToolRow node={logsNode} />
          <AiToolRow node={endpointNode} />
        </div>,
      );

      for (const trigger of Array.from(container.querySelectorAll<HTMLButtonElement>('button.ai-tool-row'))) {
        await user.click(trigger);
      }

      const hostView = container.querySelector('[data-ai-tool-view="diagnostic-host"]');
      expect(hostView).toHaveClass('@container/diagnostic-host');
      expect(hostView?.textContent).toContain('prod-hk-01');
      expect(hostView?.textContent).toContain('8 核');
      expect(hostView?.textContent).toContain('16.0 GB');
      expect(hostView?.textContent).toContain('docker');
      expect(hostView?.textContent).not.toContain('schemaVersion');
      expect(hostView?.textContent).not.toContain('limitations');
      for (const rowKey of ['system', 'cpu', 'memory', 'disk']) {
        const row = hostView?.querySelector(`[data-diagnostic-host-row="${rowKey}"]`);
        expect(row).toHaveClass('flex-col', '@min-[28rem]/diagnostic-host:flex-row');
      }
      const capabilitiesRow = hostView?.querySelector('[data-diagnostic-host-row="capabilities"]');
      expect(capabilitiesRow).toHaveClass('flex-col', '@min-[28rem]/diagnostic-host:flex-row');
      expect(hostView?.querySelector('[data-diagnostic-host-capabilities]')).toHaveClass(
        'justify-start',
        '@min-[28rem]/diagnostic-host:justify-end',
      );

      const serviceView = container.querySelector('[data-ai-tool-view="diagnostic-service"]');
      expect(serviceView?.textContent).toContain('nginx.service');
      expect(serviceView?.textContent).toContain('active (running)');
      expect(serviceView?.textContent).toContain('1482');
      expect(serviceView?.textContent).not.toContain('consistency');

      const logsView = container.querySelector('[data-ai-tool-view="diagnostic-logs"]');
      expect(logsView?.textContent).toContain('upstream prematurely closed connection (502)');
      expect(logsView?.querySelector('[data-diagnostic-logs-truncated]')).toBeInTheDocument();
      expect(logsView?.textContent).not.toContain('cursor-secret');
      expect(logsView?.textContent).not.toContain('boot-1');

      const endpointView = container.querySelector('[data-ai-tool-view="diagnostic-endpoint"]');
      expect(endpointView?.textContent).toContain('https://api.example.com/health');
      expect(endpointView?.textContent).toContain('203.0.113.10');
      expect(endpointView?.textContent).toContain('TLSv1.3');
      expect(endpointView?.textContent).toContain('HEAD 200');
      expect(endpointView?.textContent).not.toContain('vantagePoint');
    } finally {
      useAppStore.setState({ locale: 'en-US' });
      await initI18n('en-US');
    }
  });

  it('renders structured probe_http headers, empty response notice, interactive terminal screens, and Vim bridge views without raw JSON', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');
    try {
      const user = userEvent.setup();
      const emptyProbe: AiConversationNodeOf<'tool'> = {
        ...node,
        key: 'tool:probe-empty',
        name: 'probe_http',
        nativeName: 'probe_http',
        title: null,
        summary: 'Loopback HTTP head returned status 204 from 127.0.0.1:8080.',
        input: { method: 'head', port: 8080, path: '/healthz' },
        output: {
          method: 'head',
          url: 'http://127.0.0.1:8080/healthz',
          status: 204,
          contentType: 'text/plain; charset=utf-8',
          body: '',
          bodyBytes: 0,
          truncated: false,
          redirectsFollowed: false,
          networkScope: 'targetLoopback',
        },
      };
      const readTerm: AiConversationNodeOf<'tool'> = {
        ...node,
        key: 'tool:read-term',
        name: 'read_terminal',
        nativeName: 'read_terminal',
        title: null,
        summary: 'Terminal screen was read.',
        input: {},
        output: {
          contractVersion: 1,
          credentialLikePrompt: false,
          snapshot: {
            columns: 120,
            rows: 36,
            title: 'root@prod-hk',
            content: ['root@prod-hk:~# systemctl status nginx', '● nginx.service - active (running)', '', ''],
          },
        },
      };
      const writeTermInput: AiConversationNodeOf<'tool'> = {
        ...node,
        key: 'tool:write-term-input',
        name: 'write_terminal_input',
        nativeName: 'write_terminal_input',
        title: null,
        summary: 'Terminal input was accepted by the active Agent lease.',
        input: { inputKind: 'key', key: 'Enter' },
        output: { contractVersion: 1, receipt: { accepted: true } },
      };
      const inspectVim: AiConversationNodeOf<'tool'> = {
        ...node,
        key: 'tool:inspect-vim',
        name: 'inspect_vim_buffer',
        nativeName: 'inspect_vim_buffer',
        title: null,
        summary: 'Inspected the active editor buffer.',
        input: {},
        output: {
          outcome: 'observed',
          editor: 'neovim',
          snapshot: {
            id: 'snap-1',
            path: '/etc/nginx/nginx.conf',
            windowId: 1000,
            bufferId: 2,
            changedTick: 9,
            line: 42,
            byteColumn: 5,
            lineCount: 128,
            modified: true,
            modifiable: true,
            readOnly: false,
          },
        },
      };

      const { container } = render(
        <div>
          <AiToolRow node={emptyProbe} />
          <AiToolRow node={readTerm} />
          <AiToolRow node={writeTermInput} />
          <AiToolRow node={inspectVim} />
        </div>,
      );

      // write_terminal_input succeeds as a static non-expandable status row
      expect(container.querySelector('[data-ai-tool-static]')).toHaveTextContent('终端输入');
      expect(container.querySelector('[data-ai-tool-static]')).toHaveTextContent('按键 Enter');

      for (const trigger of Array.from(container.querySelectorAll<HTMLButtonElement>('button.ai-tool-row'))) {
        await user.click(trigger);
      }

      const webView = container.querySelector('[data-ai-tool-view="web"]');
      expect(webView?.textContent).toContain('HEAD http://127.0.0.1:8080/healthz');
      expect(webView?.textContent).toContain('HTTP 204');
      expect(webView?.querySelector('[data-http-probe-empty]')).toHaveTextContent('无响应体');
      expect(webView?.textContent).not.toContain('networkScope');
      expect(toolOutputForCopy(emptyProbe)).toBe('');

      const screenView = container.querySelector('[data-ai-tool-view="terminal-screen"]');
      expect(screenView?.textContent).toContain('systemctl status nginx');
      expect(screenView?.textContent).not.toContain('contractVersion');

      const vimView = container.querySelector('[data-ai-tool-view="vim"]');
      expect(vimView?.textContent).toContain('/etc/nginx/nginx.conf');
      expect(vimView?.textContent).toContain('Neovim');
      expect(vimView?.textContent).toContain('第 42 / 128 行');
      expect(vimView?.textContent).not.toContain('changedTick');
      expect(vimView?.textContent).not.toContain('windowId');

      // Pending probe_http stays a non-expandable static status row
      const pendingProbe: AiConversationNodeOf<'tool'> = {
        ...emptyProbe,
        key: 'tool:probe-running',
        state: 'running',
        output: null,
      };
      const emptyCapabilitiesHost: AiConversationNodeOf<'tool'> = {
        ...node,
        key: 'tool:host-empty-cap',
        name: 'inspect_host',
        nativeName: 'inspect_host',
        output: {
          schemaVersion: 1,
          status: 'ok',
          data: {
            observations: {
              capabilities: { status: 'ok', data: { commands: { docker: false, nginx: false } } },
            },
          },
        },
      };
      const searchNoQuery: AiConversationNodeOf<'tool'> = {
        ...node,
        key: 'tool:search-no-query',
        name: 'search_text',
        nativeName: 'search_text',
        summary: 'Search',
        input: {},
        output: {
          matches: [{ path: '/app/main.ts', line: 3, preview: 'Search something here' }],
          truncated: false,
        },
      };

      const { container: edgeContainer } = render(
        <div>
          <AiToolRow node={pendingProbe} />
          <AiToolExpandedContent node={emptyCapabilitiesHost} />
          <AiToolExpandedContent node={searchNoQuery} />
        </div>,
      );
      expect(edgeContainer.querySelector('[data-ai-tool-static]')).toHaveTextContent('HTTP 检查');
      expect(edgeContainer.querySelector('[data-diagnostic-host-empty]')).toHaveTextContent('无输出');
      expect(edgeContainer.querySelector('[data-ai-tool-view="search"] mark')).toBeNull();
    } finally {
      useAppStore.setState({ locale: 'en-US' });
      await initI18n('en-US');
    }
  });

  it('renders unexecuted preparation and scheduler rejections as FailureSurface without IN/OUT raw JSON for all tools', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');

    const preparationPayload = {
      code: 'TOOL_PREPARATION_REJECTED',
      phase: 'preparation',
      execution: 'notStarted',
      executed: false,
      retryable: false,
      recoveryAction: 'inspectErrorAndCorrectRequest',
      inputSchema: {
        additionalProperties: false,
        properties: { cursor: { maxLength: 4096, minLength: 1, type: 'string' } },
      },
    };

    const rejectedQueryLogs: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:query-logs-prep-fail',
      name: 'query_logs',
      nativeName: 'query_logs',
      state: 'rejected',
      input: {
        maxEntries: 50,
        service: 'lis-report-publish.service',
        sinceUnixMs: 1798029635000,
        untilUnixMs: 1798116100000,
      },
      summary: 'query_logs window must be increasing and <= 24h',
      error: null,
      output: preparationPayload,
    };

    const row = render(<AiToolRow node={rejectedQueryLogs} />);
    expect(row.container.querySelector('.ai-disclosure-title')).toHaveTextContent('Query logs');
    expect(row.container.querySelector('.ai-disclosure-summary')).toHaveTextContent('lis-report-publish.service');
    expect(row.container.querySelector('.ai-tool-meta')).toHaveTextContent('Failed');
    row.unmount();

    const rejectedCases: readonly AiConversationNodeOf<'tool'>[] = [
      rejectedQueryLogs,
      {
        ...node,
        key: 'tool:plan-prep-fail',
        name: 'update_plan',
        state: 'rejected',
        input: { steps: [] },
        summary: 'Invalid update_plan arguments: steps must not be empty',
        error: null,
        output: preparationPayload,
      },
      {
        ...node,
        key: 'tool:trash-prep-fail',
        name: 'trash_file',
        state: 'rejected',
        input: { path: '/tmp/foo' },
        summary: 'trash_file path is outside allowed root',
        error: null,
        output: preparationPayload,
      },
      {
        ...node,
        key: 'tool:terminal-prep-fail',
        name: 'run_terminal_command',
        state: 'rejected',
        input: { command: 'ls' },
        summary: 'run_terminal_command missing required parameter',
        error: null,
        output: preparationPayload,
      },
      {
        ...node,
        key: 'tool:scheduler-not-started',
        name: 'inspect_service',
        nativeName: 'inspect_service',
        state: 'rejected',
        input: { service: 'nginx.service' },
        summary: 'Tool not started: approval settled after restart',
        error: null,
        output: { schedulerAdmission: 'notStarted', reason: 'approvalSettledAfterRestart' },
      },
    ];

    for (const rejectedCase of rejectedCases) {
      const { container, unmount } = render(<AiToolExpandedContent node={rejectedCase} />);
      expect(container.querySelector('[data-ai-tool-view="error"]')).not.toBeNull();
      expect(container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();
      expect(container.querySelector('.ai-io-card')).toBeNull();
      expect(container.querySelector('.ai-io-label')).toBeNull();
      expect(container.textContent).toContain(rejectedCase.summary ?? '');
      expect(container.textContent).not.toContain('TOOL_PREPARATION_REJECTED');
      expect(container.textContent).not.toContain('inputSchema');
      expect(container.textContent).not.toContain('schedulerAdmission');
      expect(toolOutputForCopy(rejectedCase)).toBe(rejectedCase.summary);
      unmount();
    }
  });

  it('never leaks raw IN/OUT JSON for vim rejections, notRestartable cancellations, uncertain receipts, failed fleet/subagent controls, or pending/approval structured rows', async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');

    const receiptCases: readonly { readonly node: AiConversationNodeOf<'tool'>; readonly forbidden: string }[] = [
      {
        node: {
          ...node,
          key: 'tool:vim-rejected-read',
          name: 'inspect_vim_buffer',
          nativeName: 'inspect_vim_buffer',
          state: 'rejected',
          input: {},
          summary: 'Activate the bridge in the current Vim or Neovim from Normal mode.',
          error: null,
          output: { reason: 'editorNotAttached', activationCommand: ':source $SHELLSPAN_VIM_BRIDGE' },
        },
        forbidden: 'editorNotAttached',
      },
      {
        node: {
          ...node,
          key: 'tool:vim-rejected-edit',
          name: 'insert_vim_text',
          nativeName: 'insert_vim_text',
          state: 'rejected',
          input: { text: 'hello' },
          summary: 'The active buffer is outside the supported file scope.',
          error: null,
          output: { reason: 'unsupportedFile' },
        },
        forbidden: 'unsupportedFile',
      },
      {
        node: {
          ...node,
          key: 'tool:recovery-not-restartable',
          name: 'query_logs',
          nativeName: 'query_logs',
          state: 'failed',
          input: { service: 'nginx.service' },
          summary: 'Cancelled because the call is not restartable.',
          error: null,
          output: { recovery: 'notRestartable', reason: 'restartBlocked' },
        },
        forbidden: 'notRestartable',
      },
      {
        node: {
          ...node,
          key: 'tool:sandbox-not-started',
          name: 'run_terminal_command',
          state: 'failed',
          input: { command: 'echo hi' },
          summary: 'Remote sandbox failed to launch command.',
          error: 'Remote sandbox failed to launch command.',
          output: { started: false, sandbox: 'bubblewrap' },
        },
        forbidden: '"bubblewrap"',
      },
      {
        node: {
          ...node,
          key: 'tool:uncertain-receipt',
          name: 'transfer_file',
          nativeName: 'transfer_file',
          state: 'uncertain',
          input: { direction: 'upload', sourcePath: '/a', destinationPath: '/b' },
          summary: 'completion unavailable',
          error: 'completion unavailable',
          output: { state: 'uncertain', noAutoReplay: true },
        },
        forbidden: 'noAutoReplay',
      },
      {
        node: {
          ...node,
          key: 'tool:fleet-failed-structured',
          name: 'fleet_abort',
          nativeName: 'fleet_abort',
          state: 'failed',
          input: { fleetId: 'fleet-secret-9' },
          summary: 'Fleet execution failed on 2 targets',
          error: 'Fleet execution failed on 2 targets',
          output: { fleet: { fleetId: 'fleet-secret-9', status: 'failed' } },
        },
        forbidden: 'fleet-secret-9',
      },
      {
        node: {
          ...node,
          key: 'tool:inspect-child-failed',
          name: 'inspect_child_agent',
          nativeName: 'inspect_child_agent',
          state: 'failed',
          input: { childSessionId: 'child-secret-7' },
          summary: 'Child session inspection timed out',
          error: 'Child session inspection timed out',
          output: { childSessionId: 'child-secret-7' },
        },
        forbidden: 'child-secret-7',
      },
    ];

    for (const entry of receiptCases) {
      const { container, unmount } = render(<AiToolExpandedContent node={entry.node} />);
      expect(container.querySelector('[data-ai-tool-view="error"]'), entry.node.key).not.toBeNull();
      expect(container.querySelector('[data-ai-tool-view="generic"]'), entry.node.key).toBeNull();
      expect(container.querySelector('.ai-io-card'), entry.node.key).toBeNull();
      expect(container.textContent, entry.node.key).toContain(entry.node.summary);
      expect(container.textContent, entry.node.key).not.toContain(entry.forbidden);
      if (entry.node.state === 'uncertain') {
        expect(container.querySelector('[data-ai-tool-view="error"] pre')).not.toHaveAttribute('data-error');
      }
      unmount();
    }

    const staticPendingCases: readonly AiConversationNodeOf<'tool'>[] = [
      { ...node, key: 'tool:skill-running', name: 'skill', state: 'running', input: { name: 'service-diagnosis' }, output: null },
      { ...node, key: 'tool:propose-skill-running', name: 'propose_skill', state: 'running', input: { name: 'nginx-502' }, output: null },
      { ...node, key: 'tool:trash-running', name: 'trash_file', state: 'running', input: { path: '/tmp/old.log' }, output: null },
      { ...node, key: 'tool:logs-approval', name: 'query_logs', state: 'approval', input: { service: 'nginx.service' }, output: null },
      { ...node, key: 'tool:transfer-approval', name: 'transfer_file', state: 'approval', input: { direction: 'upload', destinationPath: '/etc/app.conf' }, output: null },
    ];
    for (const pendingCase of staticPendingCases) {
      const { container, unmount } = render(<AiToolRow node={pendingCase} />);
      expect(container.querySelector('button.ai-tool-row'), pendingCase.key).toBeNull();
      expect(container.querySelector('.ai-tool-row[data-ai-tool-static]'), pendingCase.key).not.toBeNull();
      unmount();
    }

    const savedProposal: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:propose-skill-saved',
      name: 'propose_skill',
      nativeName: 'propose_skill',
      state: 'succeeded',
      input: { name: 'nginx-502', scope: 'workspace' },
      summary: "Saved Skill 'nginx-502' in workspace scope.",
      output: {
        status: 'saved',
        scope: 'workspace',
        name: 'nginx-502',
        relativePath: '.shellspan/skills/nginx-502/SKILL.md',
        fileHash: 'sha256-secret-hash',
        editedByUser: false,
      },
    };
    const proposalExpanded = render(<AiToolExpandedContent node={savedProposal} />);
    expect(proposalExpanded.container.querySelector('[data-ai-tool-view="propose-skill"]')).not.toBeNull();
    expect(proposalExpanded.container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();
    expect(proposalExpanded.container.querySelector('.ai-io-card')).toBeNull();
    expect(proposalExpanded.container.textContent).toContain('/nginx-502');
    expect(proposalExpanded.container.textContent).toContain('.shellspan/skills/nginx-502/SKILL.md');
    expect(proposalExpanded.container.textContent).not.toContain('sha256-secret-hash');
    proposalExpanded.unmount();

    // Offloaded generic/diagnostic/app_inspect/MCP tool results never fall back to IN/OUT raw JSON.
    const offloadedQueryLogs: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:query-logs-offloaded',
      name: 'query_logs',
      nativeName: 'query_logs',
      state: 'succeeded',
      input: { service: 'nginx.service', maxEntries: 200 },
      summary: 'Collected 200 log entries',
      output: {
        status: 'ok',
        service: 'nginx.service',
        artifactRef: `artifact-${'f'.repeat(32)}`,
        sizeBytes: 65536,
        sha256: 'e'.repeat(64),
        readWith: 'read_tool_result',
        truncated: true,
      },
    };
    const offloadedLogsView = render(<AiToolExpandedContent node={offloadedQueryLogs} />);
    expect(offloadedLogsView.container.querySelector('[data-ai-tool-view="stored-output"]')).not.toBeNull();
    expect(offloadedLogsView.container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();
    expect(offloadedLogsView.container.querySelector('.ai-io-card')).toBeNull();
    expect(offloadedLogsView.container.textContent).toContain('64 KB');
    expect(offloadedLogsView.container.textContent).not.toContain('read_tool_result');
    expect(offloadedLogsView.container.textContent).not.toContain('artifact-fff');
    offloadedLogsView.unmount();

    const emptyMcp: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:mcp-empty',
      name: 'call_mcp_tool',
      nativeName: 'call_mcp_tool',
      state: 'succeeded',
      input: { serverId: 'docs', toolName: 'ping' },
      output: null,
    };
    const emptyMcpView = render(<AiToolExpandedContent node={emptyMcp} />);
    expect(emptyMcpView.container.querySelector('[data-ai-tool-view="mcp"]')).not.toBeNull();
    expect(emptyMcpView.container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();
    expect(emptyMcpView.container.querySelector('.ai-io-card')).toBeNull();
    emptyMcpView.unmount();

    const futureAppInspect: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:app-inspect-future',
      name: 'app_inspect',
      nativeName: 'app_inspect',
      state: 'succeeded',
      input: { resource: 'customResource' },
      output: {
        resource: 'customResource',
        total: 1,
        items: [{ id: 'hidden-id-1', displayName: 'Primary Item', status: 'ready' }],
      },
    };
    const futureInspectView = render(<AiToolExpandedContent node={futureAppInspect} />);
    expect(futureInspectView.container.querySelector('[data-ai-tool-view="appInspect"]')).not.toBeNull();
    expect(futureInspectView.container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();
    expect(futureInspectView.container.textContent).toContain('Primary Item');
    expect(futureInspectView.container.textContent).not.toContain('hidden-id-1');
    futureInspectView.unmount();
  });

  it('does not render pre-execution input explanation as a failure diagnostic when no tool result arrived', () => {
    const cases: readonly AiConversationNodeOf<'tool'>[] = [
      {
        ...node,
        key: 'tool:stopped-diagnostic',
        name: 'inspect_service',
        nativeName: 'inspect_service',
        state: 'failed',
        input: { service: 'nginx.service', explanation: 'Inspect nginx service status before reload.' },
        summary: 'Inspect nginx service status before reload.',
        output: null,
        error: null,
      },
      {
        ...node,
        key: 'tool:stopped-structured',
        name: 'transfer_file',
        nativeName: 'transfer_file',
        state: 'failed',
        input: {
          direction: 'upload',
          sourcePath: 'local.conf',
          destinationPath: '/etc/nginx/local.conf',
          explanation: 'Upload generated config to remote host.',
        },
        summary: 'Upload generated config to remote host.',
        output: null,
        error: null,
      },
      {
        ...node,
        key: 'tool:rejected-before-result',
        name: 'trash_file',
        nativeName: 'trash_file',
        state: 'rejected',
        input: { path: 'tmp.txt', explanation: 'Move temporary file to trash.' },
        summary: 'Move temporary file to trash.',
        output: null,
        error: null,
      },
    ];

    for (const item of cases) {
      const { container, unmount } = render(<AiToolExpandedContent node={item} />);
      expect(container.querySelector('[data-ai-tool-view="error"]')).toBeNull();
      unmount();
    }
  });

  it('strips search root prefix even when match path and rootPath mix Windows verbatim and backslash forms', () => {
    const searchNode: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:search-win-mixed',
      name: 'search_text',
      nativeName: 'search_text',
      state: 'succeeded',
      input: { path: '.', query: 'hello' },
      output: {
        rootPath: 'C:\\Users\\zhengbiwen\\cool-page',
        matches: [
          {
            path: '\\\\?\\C:\\Users\\zhengbiwen\\cool-page\\src\\index.ts',
            line: 12,
            preview: 'const greeting = "hello";',
          },
        ],
      },
    };
    const { container, unmount } = render(<AiToolExpandedContent node={searchNode} />);
    expect(container.textContent).toContain('src/index.ts');
    expect(container.textContent).not.toContain('\\\\?\\');
    expect(container.textContent).not.toContain('C:/Users/zhengbiwen/cool-page/src/index.ts');
    unmount();
  });

  it('virtualizes large scrollable read_file previews with bounded DOM rows and 4-digit line gutters', () => {
    const totalLines = 1050;
    const longFile = Array.from({ length: totalLines }, (_, idx) => `line-${idx + 1}`).join('\n');
    const largeNode: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:read-virtual-1',
      name: 'read_file',
      input: { path: 'big.log' },
      output: { path: 'big.log', content: longFile },
    };

    const { container } = render(<AiToolExpandedContent node={largeNode} />);
    const pre = container.querySelector('.ai-read-lines');
    expect(pre).toHaveAttribute('data-read-virtualized', 'true');
    expect(pre).toHaveAttribute('data-read-total-lines', String(totalLines));
    const renderedRows = container.querySelectorAll('.ai-read-line');
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(60);
    expect(container.querySelector('[data-read-pagination]')).toBeNull();
    expect(container.querySelector('.ai-read-line-number')).toHaveClass('w-[42px]');
  });

  it.each(['zh-CN', 'en-US'] as const)('paginates non-scrollable long read_file previews, widens 4-digit line gutters, and resets on key change in %s', async (locale) => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const user = userEvent.setup();
    const totalLines = 1050;
    const longFile = Array.from({ length: totalLines }, (_, idx) => `line-${idx + 1}`).join('\n');
    const firstNode: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:read-long-1',
      name: 'read_file',
      input: { path: 'big.log' },
      output: { path: 'big.log', content: longFile },
    };

    const { container, rerender } = render(<AiToolExpandedContent node={firstNode} scrollable={false} />);
    expect(container.querySelector('.ai-read-lines')).not.toHaveAttribute('data-read-virtualized');
    expect(container.querySelectorAll('.ai-read-line')).toHaveLength(200);
    expect(container.querySelector('.ai-read-line-number')).toHaveClass('w-[34px]');

    const pagination = container.querySelector('[data-read-pagination]');
    expect(pagination).not.toBeNull();
    const showAllButton = container.querySelector<HTMLButtonElement>('.ai-read-pagination-main')!;
    const stepButton = container.querySelector<HTMLButtonElement>('.ai-read-pagination-step')!;
    expect(showAllButton).toHaveTextContent(locale === 'zh-CN' ? '显示剩余 850 行' : 'Show remaining 850 lines');
    expect(stepButton).toHaveTextContent('+200');

    await user.click(stepButton);
    expect(container.querySelectorAll('.ai-read-line')).toHaveLength(400);
    expect(showAllButton).toHaveTextContent(locale === 'zh-CN' ? '显示剩余 650 行' : 'Show remaining 650 lines');

    await user.click(showAllButton);
    expect(container.querySelectorAll('.ai-read-line')).toHaveLength(totalLines);
    expect(container.querySelector('[data-read-pagination]')).toBeNull();
    expect(container.querySelector('.ai-read-line-number')).toHaveClass('w-[42px]');
    expect(container.querySelectorAll('.ai-read-line-number')[totalLines - 1]).toHaveTextContent(String(totalLines));

    // Switching to another tool node resets the visible line limit back to 200.
    rerender(<AiToolExpandedContent node={{ ...firstNode, key: 'tool:read-long-2' }} scrollable={false} />);
    expect(container.querySelectorAll('.ai-read-line')).toHaveLength(200);
    expect(container.querySelector('[data-read-pagination]')).not.toBeNull();
  });

  it.each(['zh-CN', 'en-US'] as const)('truncates excessively long single lines visually with an inline expand action while keeping copy output intact in %s', async (locale) => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const longSingleLine = 'x'.repeat(5000);
    const singleLineNode: AiConversationNodeOf<'tool'> = {
      ...node,
      key: 'tool:read-minified',
      name: 'read_file',
      input: { path: 'bundle.min.js' },
      output: { path: 'bundle.min.js', content: longSingleLine },
    };

    const { container, rerender } = render(<AiToolExpandedContent node={singleLineNode} />);
    const row = container.querySelector('.ai-read-line')!;
    expect(row).toHaveAttribute('data-line-truncated', 'true');
    const textCell = row.querySelectorAll('span')[1];
    expect(textCell?.textContent).toBe(`${'x'.repeat(4096)}…`);
    const expandButton = container.querySelector<HTMLButtonElement>('[data-read-expand-line="1"]')!;
    expect(expandButton).toHaveTextContent(
      locale === 'zh-CN' ? '已省略 904 字符 · 显示完整行' : '904 chars omitted · Show full line',
    );
    expect(container.querySelector('[data-read-pagination]')).toBeNull();

    await user.click(screen.getByRole('button', { name: locale === 'zh-CN' ? '复制输出' : 'Copy output' }));
    expect(writeText).toHaveBeenCalledWith(longSingleLine);

    await user.click(expandButton);
    expect(container.querySelector('.ai-read-line')).not.toHaveAttribute('data-line-truncated');
    expect(container.querySelector('[data-read-expand-line="1"]')).toBeNull();
    expect(container.querySelectorAll('.ai-read-line span')[1]?.textContent).toBe(longSingleLine);

    // Switching tool nodes resets expanded long-line state.
    rerender(<AiToolExpandedContent node={{ ...singleLineNode, key: 'tool:read-minified-2' }} />);
    expect(container.querySelector('.ai-read-line')).toHaveAttribute('data-line-truncated', 'true');
    expect(container.querySelector('[data-read-expand-line="1"]')).not.toBeNull();
  });
});

afterAll(() => {
  rmSync(join(process.cwd(), 'artifacts/tests/ai-tool-presentation'), { recursive: true, force: true });
  rmSync(join(process.cwd(), 'artifacts/tests/ai-tool-diff'), { recursive: true, force: true });
});
