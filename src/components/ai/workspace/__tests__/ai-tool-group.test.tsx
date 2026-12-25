import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AiConversationNode, AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { conversationRows, groupTurnProcessChildren } from '../ai-conversation-rows';
import { aiConversationNodeRevision } from '../ai-conversation-node-seat';
import { AiConversation } from '../ai-conversation';

function toolNode(
  id: string,
  name: string,
  overrides: Partial<AiConversationNodeOf<'tool'>> = {},
): AiConversationNodeOf<'tool'> {
  return {
    kind: 'tool',
    key: `tool:${id}`,
    sourceKind: 'agent',
    sessionId: 'sess-group',
    turnId: 'turn-1',
    stepId: 'step-1',
    firstSeq: 1,
    lastSeq: 2,
    timestamp: '2026-11-22T12:00:00.000Z',
    callId: id,
    name,
    nativeName: name,
    title: null,
    summary: '',
    state: 'succeeded',
    effect: 'readOnly',
    durationMs: 120,
    detailRef: { kind: 'agentTool', sessionId: 'sess-group', callId: id },
    evidenceRefs: [],
    input: name === 'search_text' ? { query: `pattern-${id}` } : { path: `/etc/nginx/${id}.conf` },
    output: { content: `output-${id}` },
    error: null,
    target: null,
    idempotency: 'yes',
    approval: null,
    ...overrides,
  };
}

function reasoningNode(
  id: string,
  overrides: Partial<AiConversationNodeOf<'reasoning'>> = {},
): AiConversationNodeOf<'reasoning'> {
  return {
    kind: 'reasoning',
    key: `reasoning:turn-1:${id}`,
    sourceKind: 'agent',
    sessionId: 'sess-group',
    turnId: 'turn-1',
    stepId: id,
    firstSeq: 1,
    lastSeq: 2,
    timestamp: '2026-11-22T12:00:00.000Z',
    requestId: `req-${id}`,
    summary: `Thought ${id}`,
    content: `Thought ${id}`,
    state: 'completed',
    startedAtUnixMs: 1_700_000_000_000,
    durationMs: 1000,
    ...overrides,
  };
}

function turnProcessNode(
  children: readonly AiConversationNodeOf<'turnProcess'>['children'][number][],
  overrides: Partial<AiConversationNodeOf<'turnProcess'>> = {},
): AiConversationNodeOf<'turnProcess'> {
  return {
    kind: 'turnProcess',
    key: 'process:turn-1',
    sourceKind: 'agent',
    sessionId: 'sess-group',
    turnId: 'turn-1',
    stepId: 'step-1',
    firstSeq: 1,
    lastSeq: 10,
    timestamp: '2026-11-22T12:00:00.000Z',
    status: 'running',
    answerGeneration: 'req-1',
    hasStartBoundary: true,
    hasEndBoundary: false,
    childKeys: children.map((child) => child.key),
    children,
    ...overrides,
  };
}

describe('consecutive read-only tool grouping', () => {
  beforeEach(async () => {
    useAppStore.setState({ locale: 'en-US' });
    await initI18n('en-US');
  });

  afterEach(cleanup);

  it('groups >=2 consecutive succeeded read/search tools and keeps non-groupable tools separate', () => {
    const read1 = toolNode('r1', 'read_file');
    const search1 = toolNode('s1', 'search_text');
    const edit1 = toolNode('e1', 'apply_patch', { effect: 'stateChange', input: { path: 'app.ts' } });
    const singleRead = toolNode('r2', 'read_file');
    const failedRead = toolNode('r3', 'read_file', { state: 'failed', error: 'ENOENT' });
    const runningRead = toolNode('r4', 'read_file', { state: 'running' });
    const read5 = toolNode('r5', 'read_file');
    const read6 = toolNode('r6', 'list_directory', { input: { path: '/etc/nginx/conf.d' } });

    const process = turnProcessNode([read1, search1, edit1, singleRead, failedRead, runningRead, read5, read6]);
    const entries = groupTurnProcessChildren(process.children);

    expect(entries).toHaveLength(6);
    expect(entries[0].node.key).toBe('tool:r1');
    expect(entries[0].groupedTools?.map((tool) => tool.key)).toEqual(['tool:r1', 'tool:s1']);
    expect(entries[1].node.key).toBe('tool:e1');
    expect(entries[1].groupedTools).toBeUndefined();
    expect(entries[2].node.key).toBe('tool:r2');
    expect(entries[2].groupedTools).toBeUndefined();
    expect(entries[3].node.key).toBe('tool:r3');
    expect(entries[3].groupedTools).toBeUndefined();
    expect(entries[4].node.key).toBe('tool:r4');
    expect(entries[4].groupedTools).toBeUndefined();
    expect(entries[5].node.key).toBe('tool:r5');
    expect(entries[5].groupedTools?.map((tool) => tool.key)).toEqual(['tool:r5', 'tool:r6']);

    const rows = conversationRows([process]);
    expect(rows[0].processChildKeys).toEqual(['tool:r1', 'tool:e1', 'tool:r2', 'tool:r3', 'tool:r4', 'tool:r5']);
  });

  it('updates a group in place without remounting and expands to show individual tool rows', async () => {
    const read1 = toolNode('nginx', 'read_file', { durationMs: 80 });
    const read2 = toolNode('upstream', 'read_file', { durationMs: 120 });
    const search1 = toolNode('proxy', 'search_text', { durationMs: 50 });

    const initialNodes: AiConversationNode[] = [
      turnProcessNode([read1, read2], { sessionId: 'sess-group:inplace' }),
    ];
    const { container, rerender } = render(
      <AiConversation nodes={initialNodes} status="running" throughSeq={4} />,
    );

    const trigger = container.querySelector<HTMLButtonElement>('[data-tool-group] button')!;
    expect(trigger).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveTextContent('Read');
    expect(trigger).toHaveTextContent('2 files · nginx.conf, upstream.conf');

    const nextNodes: AiConversationNode[] = [
      turnProcessNode([read1, read2, search1], { sessionId: 'sess-group:inplace', lastSeq: 12 }),
    ];
    rerender(<AiConversation nodes={nextNodes} status="running" throughSeq={6} />);

    const updatedTrigger = container.querySelector<HTMLButtonElement>('[data-tool-group] button')!;
    expect(updatedTrigger).toBe(trigger);
    expect(updatedTrigger).toHaveTextContent('Explored');
    expect(updatedTrigger).toHaveTextContent('2 reads, 1 search');

    fireEvent.click(updatedTrigger);
    expect(updatedTrigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('/etc/nginx/nginx.conf')).toBeVisible();
    expect(screen.getByText('/etc/nginx/upstream.conf')).toBeVisible();
    expect(screen.getByText('pattern-proxy')).toBeVisible();
  });

  it('renders localized zh-CN copy for read-only, search-only, and mixed tool groups', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await initI18n('zh-CN');

    const s1 = toolNode('s1', 'search_text', { input: { query: 'worker_processes' } });
    const s2 = toolNode('s2', 'search_text', { input: { query: 'proxy_pass' } });
    const { container } = render(
      <AiConversation
        nodes={[turnProcessNode([s1, s2], { sessionId: 'sess-group:zh' })]}
        status="running"
        throughSeq={4}
      />,
    );

    const trigger = container.querySelector<HTMLButtonElement>('[data-tool-group] button')!;
    expect(trigger).toHaveTextContent('已搜索');
    expect(trigger).toHaveTextContent('2 次 · worker_processes, proxy_pass');
  });

  it('changes tool node revision when backgroundJob, linkedBackgroundJob, or recoveredByToolKey updates without changing lastSeq', () => {
    const base = toolNode('bg-1', 'run_terminal_command');
    const withBackground = {
      ...base,
      backgroundJob: {
        processHandle: 'proc-1',
        state: 'running' as const,
        exitCode: null,
        output: 'line 1',
        observing: true,
        latestObserverToolKey: 'tool:wait-1',
        observationCount: 1,
      },
    };
    const withExitedBackground = {
      ...base,
      backgroundJob: {
        ...withBackground.backgroundJob,
        state: 'exited' as const,
        exitCode: 0,
        output: 'line 1\ndone',
        observing: false,
        observationCount: 2,
      },
    };
    const withRecovery = {
      ...base,
      state: 'failed' as const,
      recoveredByToolKey: 'tool:read-2',
    };
    expect(aiConversationNodeRevision(withBackground)).not.toBe(aiConversationNodeRevision(base));
    expect(aiConversationNodeRevision(withExitedBackground)).not.toBe(aiConversationNodeRevision(withBackground));
    expect(aiConversationNodeRevision(withRecovery)).not.toBe(aiConversationNodeRevision({ ...base, state: 'failed' }));
  });

  it('hides succeeded and running read_tool_result rows in turn process timelines while keeping failed ones visible', () => {
    const cmd = toolNode('cmd-1', 'run_terminal_command', {
      effect: 'stateChange',
      input: { command: 'fail2ban-client status sshd' },
      output: { combinedOutput: 'truncated...' },
    });
    const internalReadSucceeded = toolNode('rtr-ok', 'read_tool_result', {
      summary: 'Read stored tool result range',
      input: { artifactId: `artifact-${'a'.repeat(32)}`, offset: 0 },
      output: { artifactRef: `artifact-${'a'.repeat(32)}`, untrustedExcerpt: 'rest of output' },
    });
    const internalReadRunning = toolNode('rtr-run', 'read_tool_result', {
      state: 'running',
      summary: 'Read stored tool result range',
      input: { artifactId: `artifact-${'a'.repeat(32)}`, offset: 8192 },
      output: null,
    });
    const internalReadFailed = toolNode('rtr-fail', 'read_tool_result', {
      state: 'failed',
      summary: 'Artifact not found',
      error: 'Artifact not found',
      output: 'Artifact not found',
    });

    const entries = groupTurnProcessChildren([cmd, internalReadSucceeded, internalReadRunning, internalReadFailed]);
    expect(entries.map((entry) => entry.node.key)).toEqual(['tool:cmd-1', 'tool:rtr-fail']);

    const process = turnProcessNode([cmd, internalReadSucceeded, internalReadRunning], {
      sessionId: 'sess-group:hidden-rtr',
      status: 'completed',
      hasEndBoundary: true,
    });
    const { container } = render(
      <AiConversation nodes={[process]} status="idle" throughSeq={10} />,
    );
    expect(container.textContent).not.toContain('Read stored tool result range');
    expect(container.querySelector('.ai-turn-process-trigger')).toHaveTextContent('1 tool');
  });

  it('hides succeeded skill tool rows superseded by a matching skill-invocation context node', () => {
    const skillTool = toolNode('call-skill-1', 'skill', {
      summary: 'Loaded Skill node-todo-app',
      input: { name: 'node-todo-app' },
      output: {
        name: 'node-todo-app',
        instructions: '# Node.js Todo',
        provenance: {
          protocolVersion: 1,
          rendererVersion: 1,
          providerIdentity: 'shellspan.frozen-local.v1',
          relativePath: '.agents/skills/node-todo-app/SKILL.md',
          resourceBase: '.agents/skills',
          invocation: 'model',
          catalogRevision: 'rev-1',
          fileHash: 'fh-1',
          instructionHash: 'ih-1',
          messageIds: [],
          requestId: 'req-1',
          callId: 'call-skill-1',
          scope: {
            root: '/tmp',
            rootIdentity: '1:1',
            target: { kind: 'local', targetId: 'local-target', sessionId: 'terminal', cwd: '/tmp' },
          },
        },
        rendered: '<skill_content/>',
        renderedHash: 'rh-1',
      },
    });
    const skillContext: AiConversationNodeOf<'contextInjection'> = {
      kind: 'contextInjection',
      key: 'ctx:skill:1',
      sourceKind: 'agent',
      sessionId: 'sess-group',
      turnId: 'turn-1',
      stepId: 'step-1',
      firstSeq: 3,
      lastSeq: 3,
      timestamp: '2026-11-22T12:00:01.000Z',
      messageId: 'msg-skill-1',
      provenance: { kind: 'skill-invocation', label: '/node-todo-app', producerId: 'shellspan.skills.v1', metadata: {} },
      content: '# Node.js Todo',
      loadedSkill: skillTool.output as NonNullable<AiConversationNodeOf<'contextInjection'>['loadedSkill']>,
    };
    const failedSkillTool = toolNode('call-skill-2', 'skill', {
      state: 'failed',
      summary: 'Skill not found',
      error: 'Skill not found',
      output: 'Skill not found',
    });

    const entries = groupTurnProcessChildren([skillTool, skillContext, failedSkillTool]);
    expect(entries.map((entry) => entry.node.key)).toEqual(['ctx:skill:1', 'tool:call-skill-2']);
  });

  it('merges adjacent reasoning rows separated only by hidden internal tools or runtime context', () => {
    const readFile = toolNode('read-1', 'read_file', { firstSeq: 1, lastSeq: 2 });
    const thought1 = reasoningNode('step-1', {
      firstSeq: 3,
      lastSeq: 4,
      summary: 'Read artifact first.',
      content: 'Read artifact first.\n',
      durationMs: 1000,
    });
    const hiddenRead = toolNode('rtr-1', 'read_tool_result', {
      firstSeq: 5,
      lastSeq: 6,
      input: { artifactId: `artifact-${'a'.repeat(32)}`, offset: 0 },
      output: { artifactRef: `artifact-${'a'.repeat(32)}`, untrustedExcerpt: 'page 1' },
    });
    const hiddenRuntimeContext: AiConversationNodeOf<'contextInjection'> = {
      kind: 'contextInjection',
      key: 'ctx:runtime:1',
      sourceKind: 'agent',
      sessionId: 'sess-group',
      turnId: 'turn-1',
      stepId: 'step-2',
      firstSeq: 7,
      lastSeq: 7,
      timestamp: '2026-11-22T12:00:02.000Z',
      messageId: 'msg-runtime-1',
      provenance: { kind: 'runtime', label: 'Runtime context', producerId: 'runtime', metadata: {} },
      content: 'runtime snapshot',
    };
    const thought2 = reasoningNode('step-2', {
      firstSeq: 8,
      lastSeq: 9,
      summary: 'Continue reading remaining artifact.',
      content: 'Continue reading remaining artifact.',
      durationMs: 900,
    });
    const failedRead = toolNode('rtr-fail', 'read_tool_result', {
      firstSeq: 10,
      lastSeq: 11,
      state: 'failed',
      summary: 'Artifact not found',
      error: 'Artifact not found',
      output: 'Artifact not found',
    });
    const thought3 = reasoningNode('step-3', {
      firstSeq: 12,
      lastSeq: 13,
      summary: 'Handle missing artifact.',
      content: 'Handle missing artifact.',
      durationMs: 500,
    });

    const entries = groupTurnProcessChildren([
      readFile,
      thought1,
      hiddenRead,
      hiddenRuntimeContext,
      thought2,
      failedRead,
      thought3,
    ]);
    expect(entries.map((entry) => entry.node.key)).toEqual([
      'tool:read-1',
      'reasoning:turn-1:step-1',
      'tool:rtr-fail',
      'reasoning:turn-1:step-3',
    ]);

    const merged = entries[1].node;
    expect(merged.kind).toBe('reasoning');
    if (merged.kind === 'reasoning') {
      expect(merged.lastSeq).toBe(9);
      expect(merged.durationMs).toBe(1900);
      expect(merged.content).toBe('Read artifact first.\n\nContinue reading remaining artifact.');
      expect(merged.state).toBe('completed');
    }

    const process = turnProcessNode([readFile, thought1, hiddenRead, thought2], {
      sessionId: 'sess-group:merged-reasoning',
      status: 'running',
    });
    const { container } = render(
      <AiConversation nodes={[process]} status="running" throughSeq={10} />,
    );
    const reasoningRows = container.querySelectorAll('.ai-reasoning-row');
    expect(reasoningRows).toHaveLength(1);
    expect(reasoningRows[0].querySelector('[data-ai-reasoning-duration]')).toHaveTextContent('1.9s');

    fireEvent.click(reasoningRows[0].querySelector('button')!);
    expect(reasoningRows[0].textContent).toContain('Read artifact first.');
    expect(reasoningRows[0].textContent).toContain('Continue reading remaining artifact.');
  });

  it('continues elapsed timer seamlessly when a streaming reasoning step follows a hidden internal tool', () => {
    const completed = reasoningNode('step-1', {
      firstSeq: 1,
      lastSeq: 2,
      content: 'First thought',
      state: 'completed',
      startedAtUnixMs: 10_000,
      durationMs: 1000,
    });
    const hiddenRead = toolNode('rtr-1', 'read_tool_result', {
      firstSeq: 3,
      lastSeq: 4,
      input: { artifactId: `artifact-${'b'.repeat(32)}`, offset: 0 },
      output: { artifactRef: `artifact-${'b'.repeat(32)}`, untrustedExcerpt: 'page 1' },
    });
    const streaming = reasoningNode('step-2', {
      firstSeq: 5,
      lastSeq: 6,
      content: 'Second thought streaming',
      state: 'streaming',
      startedAtUnixMs: 12_500,
      durationMs: null,
    });

    const entries = groupTurnProcessChildren([completed, hiddenRead, streaming]);
    expect(entries).toHaveLength(1);
    const merged = entries[0].node;
    expect(merged.kind).toBe('reasoning');
    if (merged.kind === 'reasoning') {
      expect(merged.key).toBe('reasoning:turn-1:step-1');
      expect(merged.state).toBe('streaming');
      expect(merged.durationMs).toBeNull();
      expect(merged.startedAtUnixMs).toBe(11_500);
      expect(merged.content).toBe('First thought\n\nSecond thought streaming');
    }
  });
});
