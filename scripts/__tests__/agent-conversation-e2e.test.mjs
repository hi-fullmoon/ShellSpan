import { describe, expect, it } from 'vitest';

import {
  CASE_CATALOG,
  formatMarkdownReport,
  parseCliArgs,
  parseEnvFileContent,
  redactSecrets,
  resolveRuntimeEnvironment,
  selectCases,
} from '../verification/agent/verify-agent-conversation-e2e.mjs';
import {
  E2E_CASE_CATALOG,
  E2E_CASE_RUNNERS,
} from '../../src/components/ai/__tests__/agent-conversation-e2e-cases';

describe('agent conversation E2E suite & CLI runner', () => {
  it('keeps CLI catalog, TypeScript catalog, and case runners in exact sync', () => {
    const cliIds = CASE_CATALOG.map((item) => item.id);
    const tsIds = E2E_CASE_CATALOG.map((item) => item.id);
    const runnerIds = Object.keys(E2E_CASE_RUNNERS);

    expect(cliIds).toEqual(tsIds);
    expect(new Set(runnerIds)).toEqual(new Set(tsIds));
    expect(cliIds.length).toBe(16);

    for (const cliItem of CASE_CATALOG) {
      const tsItem = E2E_CASE_CATALOG.find((item) => item.id === cliItem.id);
      expect(tsItem).toBeDefined();
      expect(cliItem.suite).toBe(tsItem?.suite);
      expect(cliItem.requiresSsh).toBe(tsItem?.requiresSsh);
    }
  });

  it('parses .env files with comments, export prefixes, and quoted values', () => {
    const parsed = parseEnvFileContent(`
      # comment line
      SHELLSPAN_E2E_PROVIDER=deepseek
      export SHELLSPAN_E2E_MODEL="deepseek-chat"
      SHELLSPAN_E2E_SSH_PASSWORD='p@ss=word#1'
      SHELLSPAN_E2E_NOTE="line1\\nline2"
    `);

    expect(parsed).toEqual({
      SHELLSPAN_E2E_PROVIDER: 'deepseek',
      SHELLSPAN_E2E_MODEL: 'deepseek-chat',
      SHELLSPAN_E2E_SSH_PASSWORD: 'p@ss=word#1',
      SHELLSPAN_E2E_NOTE: 'line1\nline2',
    });
  });

  it('filters cases accurately by suite, explicit case IDs, and target', () => {
    expect(selectCases({ suite: 'all', target: 'auto' })).toHaveLength(16);
    expect(selectCases({ suite: 'core', target: 'auto' }).every((c) => c.suite === 'core')).toBe(true);
    expect(selectCases({ suite: 'all', target: 'local' }).every((c) => !c.requiresSsh)).toBe(true);
    expect(selectCases({ suite: 'all', target: 'ssh' }).every((c) => c.requiresSsh)).toBe(true);
    expect(selectCases({ suite: 'all', target: 'ssh' })).toHaveLength(2);

    const explicit = selectCases({
      cases: ['core.basic-stream-and-multiturn', 'advanced.ask-user-question'],
    });
    expect(explicit.map((c) => c.id)).toEqual([
      'core.basic-stream-and-multiturn',
      'advanced.ask-user-question',
    ]);

    expect(() => selectCases({ cases: ['nonexistent.case'] })).toThrow(/Unknown test case ID/);
    expect(() => selectCases({ suite: 'invalid-suite' })).toThrow(/Unknown suite/);
  });

  it('resolves explicit E2E provider, live fallback env, and SSH targets', () => {
    const cli = parseCliArgs(['--suite', 'all', '--case-timeout', '120']);
    const resolved = resolveRuntimeEnvironment(
      {
        SHELLSPAN_E2E_PROVIDER: 'openai',
        SHELLSPAN_E2E_API_KEY: 'dummy-api-key-fixture-9999',
        SHELLSPAN_E2E_MODEL: 'gpt-4.1-mini',
        SHELLSPAN_E2E_SSH_HOST: '10.0.0.5',
        SHELLSPAN_E2E_SSH_PORT: '2222',
        SHELLSPAN_E2E_SSH_USERNAME: 'ops',
        SHELLSPAN_E2E_SSH_PASSWORD: 'dummy-ssh-password-fixture',
      },
      cli,
    );

    expect(resolved.model).toMatchObject({
      reuseAppRoutes: false,
      presetId: 'openai',
      adapterId: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-4.1-mini',
    });
    expect(resolved.ssh).toMatchObject({
      host: '10.0.0.5',
      port: 2222,
      username: 'ops',
      authMethod: 'password',
      remoteWorkDir: '/tmp/shellspan-agent-e2e',
    });
    expect(resolved.secrets).toEqual(['dummy-api-key-fixture-9999', 'dummy-ssh-password-fixture']);

    const fallback = resolveRuntimeEnvironment(
      {
        SHELLSPAN_LIVE_MINIMAX_API_KEY: 'dummy-minimax-fixture-key',
        SHELLSPAN_LIVE_MINIMAX_MODEL: 'MiniMax-M2.7',
      },
      cli,
    );
    expect(fallback.model.presetId).toBe('minimax');
    expect(fallback.model.modelId).toBe('MiniMax-M2.7');
    expect(fallback.ssh).toBeUndefined();

    const blankOptional = resolveRuntimeEnvironment(
      {
        SHELLSPAN_E2E_PROVIDER: 'minimax',
        SHELLSPAN_E2E_ADAPTER: '',
        SHELLSPAN_E2E_BASE_URL: '',
        SHELLSPAN_E2E_REASONING_EFFORT: '',
        SHELLSPAN_E2E_API_KEY: 'dummy-minimax-fixture-key',
        SHELLSPAN_E2E_MODEL: 'MiniMax-M2.7',
      },
      cli,
    );
    expect(blankOptional.model).toMatchObject({
      presetId: 'minimax',
      adapterId: 'chat-completions',
      baseUrl: 'https://api.minimaxi.com',
      modelId: 'MiniMax-M2.7',
    });
    expect(blankOptional.model.reasoningEffort).toBeUndefined();

    expect(() => resolveRuntimeEnvironment({}, cli)).toThrow(/Missing LLM configuration/);
  });

  it('redacts secrets completely and formats Markdown report with rerun command', () => {
    const secrets = ['dummy-secret-token-abc123', 'dummy-ssh-pass-xyz789'];
    const raw = {
      ok: false,
      model: { modelId: 'gpt-4.1-mini', imageInput: 'supported', contextWindow: 128000 },
      summary: { total: 2, passed: 1, failed: 1, skipped: 0 },
      cases: [
        {
          id: 'core.basic-stream-and-multiturn',
          suite: 'core',
          title: '多轮流式对话与上下文记忆',
          status: 'passed',
          durationMs: 4200,
          details: { ok: true },
        },
        {
          id: 'terminal.ssh-remote-exec',
          suite: 'terminal',
          title: '远端 SSH 服务器连接与命令执行',
          status: 'failed',
          durationMs: 9100,
          error: 'Auth failed with dummy-ssh-pass-xyz789 and key dummy-secret-token-abc123',
          details: {},
        },
      ],
    };

    const sanitized = JSON.parse(redactSecrets(raw, secrets));
    const md = formatMarkdownReport({
      runId: 'run-test-1',
      timestamp: '2026-12-14T11:30:00Z',
      model: { modelId: 'gpt-4.1-mini' },
      ssh: { username: 'ops', host: '10.0.0.5', port: 22 },
      result: sanitized,
      artifactDir: '/tmp/artifacts',
    });

    expect(md).not.toContain('dummy-secret-token-abc123');
    expect(md).not.toContain('dummy-ssh-pass-xyz789');
    expect(md).toContain('[REDACTED]');
    expect(md).toContain('verify-agent-conversation-e2e.mjs --case terminal.ssh-remote-exec');
  });
});
