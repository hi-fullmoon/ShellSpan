import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { createServer } from 'vite';

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const E2E_SUITES = ['core', 'terminal', 'files', 'advanced'];

export const CASE_CATALOG = [
  { id: 'core.basic-stream-and-multiturn', suite: 'core', requiresSsh: false, title: '多轮流式对话与上下文记忆' },
  { id: 'core.stop-and-resume', suite: 'core', requiresSsh: false, title: '运行中停止/打断与恢复继续对话' },
  { id: 'core.queue-and-steer', suite: 'core', requiresSsh: false, title: '排队 Queue、编辑/删除队列与插队 Steer' },
  { id: 'core.session-rename-history-restore', suite: 'core', requiresSsh: false, title: '会话重命名、列表切换与历史恢复' },
  { id: 'core.markdown-export', suite: 'core', requiresSsh: false, title: '对话导出 Markdown 与结构完整性' },
  { id: 'terminal.local-exec-and-bound', suite: 'terminal', requiresSsh: false, title: '本地终端 Direct 与可见 BoundTerminal 执行' },
  { id: 'terminal.permission-and-approval', suite: 'terminal', requiresSsh: false, title: '权限模式与审批面板（拒绝 + 同意）' },
  { id: 'terminal.ssh-remote-exec', suite: 'terminal', requiresSsh: true, title: '远端 SSH 服务器连接与命令执行' },
  { id: 'terminal.ssh-approval-and-sudo', suite: 'terminal', requiresSsh: true, title: '远端 SSH 变更审批、Sudo 与沙箱状态' },
  { id: 'files.read-write-edit-diff', suite: 'files', requiresSsh: false, title: '文件写入、读取、精确编辑与 Diff 摘要' },
  { id: 'files.checkpoint-rollback', suite: 'files', requiresSsh: false, title: 'File Checkpoint 预览与一键回滚恢复' },
  { id: 'files.mention-and-chat-reference', suite: 'files', requiresSsh: false, title: '@文件引用补全与引用历史会话对话' },
  { id: 'files.document-and-image-attachments', suite: 'files', requiresSsh: false, title: '文档附件问答与图片附件上传/视觉能力' },
  { id: 'advanced.ask-user-question', suite: 'advanced', requiresSsh: false, title: 'Ask User 反问面板交互与续答' },
  { id: 'advanced.subagent-delegation', suite: 'advanced', requiresSsh: false, title: 'Subagent 子任务派生与结果汇总' },
  { id: 'advanced.error-retry-and-recovery', suite: 'advanced', requiresSsh: false, title: '上下文用量、终端断连重连与恢复检查点' },
];

const PROVIDER_DEFAULTS = {
  openai: { presetId: 'openai', adapterId: 'responses', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { presetId: 'anthropic', adapterId: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' },
  deepseek: { presetId: 'deepseek', adapterId: 'chat-completions', baseUrl: 'https://api.deepseek.com' },
  minimax: { presetId: 'minimax', adapterId: 'chat-completions', baseUrl: 'https://api.minimaxi.com' },
  kimi: { presetId: 'kimi', adapterId: 'chat-completions', baseUrl: 'https://api.moonshot.cn/v1' },
  qwen: { presetId: 'qwen', adapterId: 'chat-completions', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  glm: { presetId: 'glm', adapterId: 'chat-completions', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  openrouter: { presetId: 'openrouter', adapterId: 'chat-completions', baseUrl: 'https://openrouter.ai/api/v1' },
  ollama: { presetId: 'ollama', adapterId: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
  generic: { presetId: 'generic', adapterId: 'chat-completions', baseUrl: '' },
  'openai-compatible': { presetId: 'generic', adapterId: 'chat-completions', baseUrl: '' },
};

/** Parse a `.env`-style file without mutating process.env. */
export function parseEnvFileContent(content) {
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    }
    result[key] = value;
  }
  return result;
}

export function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      suite: { type: 'string', default: 'all' },
      case: { type: 'string' },
      target: { type: 'string', default: 'auto' },
      'env-file': { type: 'string' },
      config: { type: 'string' },
      'reuse-app-routes': { type: 'boolean', default: false },
      route: { type: 'string' },
      model: { type: 'string' },
      'case-timeout': { type: 'string', default: '180' },
      timeout: { type: 'string', default: '1200' },
      'native-binary': { type: 'string' },
      'keep-data': { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  });

  const caseTimeoutSec = Number.parseInt(values['case-timeout'], 10);
  const totalTimeoutSec = Number.parseInt(values.timeout, 10);
  assert(Number.isFinite(caseTimeoutSec) && caseTimeoutSec >= 10, '--case-timeout must be >= 10 seconds');
  assert(Number.isFinite(totalTimeoutSec) && totalTimeoutSec >= 30, '--timeout must be >= 30 seconds');
  assert(['auto', 'local', 'ssh', 'both'].includes(values.target), '--target must be auto | local | ssh | both');

  return {
    suite: values.suite,
    cases: values.case ? values.case.split(',').map((item) => item.trim()).filter(Boolean) : [],
    target: values.target,
    envFile: values['env-file'],
    configPath: values.config,
    reuseAppRoutes: values['reuse-app-routes'],
    routeId: values.route,
    modelId: values.model,
    caseTimeoutMs: caseTimeoutSec * 1000,
    totalTimeoutMs: totalTimeoutSec * 1000,
    nativeBinary: values['native-binary'],
    keepData: values['keep-data'],
    list: values.list,
    dryRun: values['dry-run'],
    help: values.help,
  };
}

export function selectCases({ suite = 'all', cases = [], target = 'auto' }) {
  const knownIds = new Set(CASE_CATALOG.map((item) => item.id));
  for (const id of cases) {
    if (!knownIds.has(id)) {
      throw new Error(`Unknown test case ID "${id}". Run with --list to see valid IDs.`);
    }
  }

  let selected;
  if (cases.length > 0) {
    const requested = new Set(cases);
    selected = CASE_CATALOG.filter((item) => requested.has(item.id));
  } else if (suite === 'all') {
    selected = [...CASE_CATALOG];
  } else {
    const requestedSuites = suite.split(',').map((s) => s.trim()).filter(Boolean);
    for (const s of requestedSuites) {
      if (!E2E_SUITES.includes(s)) {
        throw new Error(`Unknown suite "${s}". Valid suites: ${E2E_SUITES.join(', ')}, all`);
      }
    }
    const suiteSet = new Set(requestedSuites);
    selected = CASE_CATALOG.filter((item) => suiteSet.has(item.suite));
  }

  if (target === 'local') {
    selected = selected.filter((item) => !item.requiresSsh);
  } else if (target === 'ssh') {
    selected = selected.filter((item) => item.requiresSsh);
  }

  return selected;
}

export function resolveRuntimeEnvironment(env, cli, jsonConfig = null) {
  const modelJson = jsonConfig?.model ?? {};
  const sshJson = jsonConfig?.ssh ?? {};

  const reuseAppRoutes = Boolean(cli.reuseAppRoutes || modelJson.reuseAppRoutes);
  let model;
  if (reuseAppRoutes) {
    model = {
      reuseAppRoutes: true,
      presetId: 'generic',
      adapterId: 'chat-completions',
      baseUrl: '',
      modelId: cli.modelId ?? modelJson.modelId ?? env.SHELLSPAN_E2E_MODEL ?? '',
      routeId: cli.routeId ?? modelJson.routeId ?? env.SHELLSPAN_E2E_ROUTE_ID ?? undefined,
      reasoningEffort: modelJson.reasoningEffort ?? env.SHELLSPAN_E2E_REASONING_EFFORT ?? undefined,
    };
  } else {
    let providerKey = (
      modelJson.provider ??
      env.SHELLSPAN_E2E_PROVIDER ??
      env.SHELLSPAN_EVAL_PROVIDER ??
      ''
    ).trim().toLowerCase();

    let baseUrl = modelJson.baseUrl ?? env.SHELLSPAN_E2E_BASE_URL ?? env.SHELLSPAN_EVAL_API_URL ?? '';
    let apiKey = modelJson.apiKey ?? env.SHELLSPAN_E2E_API_KEY ?? env.SHELLSPAN_EVAL_API_KEY ?? '';
    let modelId = cli.modelId ?? modelJson.modelId ?? env.SHELLSPAN_E2E_MODEL ?? env.SHELLSPAN_EVAL_MODEL ?? '';

    // Seamless fallback to existing `.env.example` live provider keys
    if (!apiKey && !modelId) {
      if (env.SHELLSPAN_LIVE_MINIMAX_API_KEY) {
        providerKey = providerKey || 'minimax';
        apiKey = env.SHELLSPAN_LIVE_MINIMAX_API_KEY;
        baseUrl = baseUrl || env.SHELLSPAN_LIVE_MINIMAX_BASE_URL || PROVIDER_DEFAULTS.minimax.baseUrl;
        modelId = env.SHELLSPAN_LIVE_MINIMAX_MODEL || 'MiniMax-M2.7';
      } else if (env.SHELLSPAN_LIVE_DEEPSEEK_API_KEY) {
        providerKey = providerKey || 'deepseek';
        apiKey = env.SHELLSPAN_LIVE_DEEPSEEK_API_KEY;
        baseUrl = baseUrl || env.SHELLSPAN_LIVE_DEEPSEEK_BASE_URL || PROVIDER_DEFAULTS.deepseek.baseUrl;
        modelId = env.SHELLSPAN_LIVE_DEEPSEEK_MODEL || 'deepseek-chat';
      } else if (env.SHELLSPAN_LIVE_COMPATIBLE_BASE_URL && env.SHELLSPAN_LIVE_COMPATIBLE_MODEL) {
        providerKey = providerKey || 'generic';
        apiKey = env.SHELLSPAN_LIVE_COMPATIBLE_API_KEY || '';
        baseUrl = env.SHELLSPAN_LIVE_COMPATIBLE_BASE_URL;
        modelId = env.SHELLSPAN_LIVE_COMPATIBLE_MODEL;
      }
    }

    providerKey = providerKey || 'generic';
    const defaults = PROVIDER_DEFAULTS[providerKey] ?? PROVIDER_DEFAULTS.generic;
    baseUrl = (baseUrl || defaults.baseUrl).trim();
    const adapterId = (modelJson.adapterId || env.SHELLSPAN_E2E_ADAPTER || defaults.adapterId).trim();

    if (!baseUrl || !modelId) {
      throw new Error(
        [
          'Missing LLM configuration for Agent Conversation E2E.',
          'Configure `.env.local` (or pass --env-file / --config / --reuse-app-routes):',
          '  SHELLSPAN_E2E_PROVIDER=openai|anthropic|deepseek|minimax|kimi|qwen|glm|openrouter|ollama|generic',
          '  SHELLSPAN_E2E_BASE_URL=https://...',
          '  SHELLSPAN_E2E_API_KEY=...',
          '  SHELLSPAN_E2E_MODEL=...',
        ].join('\n'),
      );
    }

    const reasoningEffort = (modelJson.reasoningEffort || env.SHELLSPAN_E2E_REASONING_EFFORT || '').trim();
    model = {
      reuseAppRoutes: false,
      presetId: defaults.presetId,
      adapterId,
      baseUrl,
      modelId: modelId.trim(),
      ...(apiKey ? { apiKey } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }

  const sshHost = (sshJson.host ?? env.SHELLSPAN_E2E_SSH_HOST ?? '').trim();
  const sshUser = (sshJson.username ?? env.SHELLSPAN_E2E_SSH_USERNAME ?? '').trim();
  const sshPassword = sshJson.password ?? env.SHELLSPAN_E2E_SSH_PASSWORD ?? '';
  const sshKeyPath = (sshJson.privateKeyPath ?? env.SHELLSPAN_E2E_SSH_KEY_PATH ?? '').trim();
  const sshPort = Number.parseInt(String(sshJson.port ?? env.SHELLSPAN_E2E_SSH_PORT ?? '22'), 10);

  let ssh;
  if (sshHost && sshUser) {
    assert(Number.isInteger(sshPort) && sshPort > 0 && sshPort <= 65535, `Invalid SSH port: ${sshPort}`);
    const authMethod = sshKeyPath && !sshPassword ? 'key' : 'password';
    if (authMethod === 'password' && !sshPassword) {
      throw new Error('SSH target configured with host & username, but neither SHELLSPAN_E2E_SSH_PASSWORD nor SHELLSPAN_E2E_SSH_KEY_PATH was provided.');
    }
    ssh = {
      host: sshHost,
      port: sshPort,
      username: sshUser,
      authMethod,
      ...(sshPassword ? { password: sshPassword } : {}),
      ...(sshKeyPath ? { privateKeyPath: sshKeyPath } : {}),
      remoteWorkDir: (sshJson.remoteWorkDir ?? env.SHELLSPAN_E2E_SSH_REMOTE_DIR ?? '/tmp/shellspan-agent-e2e').trim(),
      sudoEnabled: String(sshJson.sudoEnabled ?? env.SHELLSPAN_E2E_SSH_SUDO ?? '').toLowerCase() === 'true' ||
        String(sshJson.sudoEnabled ?? env.SHELLSPAN_E2E_SSH_SUDO ?? '') === '1',
    };
  } else if (cli.target === 'ssh') {
    throw new Error('--target ssh requires SHELLSPAN_E2E_SSH_HOST and SHELLSPAN_E2E_SSH_USERNAME (plus password or key path).');
  }

  const secrets = [model.apiKey, ssh?.password].filter((value) => typeof value === 'string' && value.length >= 4);
  return { model, ssh, secrets };
}

export function redactSecrets(input, secrets) {
  let output = typeof input === 'string' ? input : JSON.stringify(input, null, 2);
  for (const secret of secrets) {
    if (!secret) continue;
    output = output.split(secret).join('[REDACTED]');
  }
  return output;
}

export function formatMarkdownReport({ runId, timestamp, model, ssh, result, artifactDir }) {
  const summary = result.summary ?? { total: 0, passed: 0, failed: 0, skipped: 0 };
  const statusBadge = result.ok ? 'PASS' : 'FAIL';
  const lines = [
    `# ShellSpan Agent 对话端到端自动化测试报告 (${statusBadge})`,
    '',
    `- **Run ID**: \`${runId}\``,
    `- **时间**: ${timestamp}`,
    `- **模型**: \`${result.model?.modelId ?? model.modelId ?? '(default route)'}\` (vision: \`${result.model?.imageInput ?? 'unknown'}\`, contextWindow: \`${result.model?.contextWindow ?? 'unknown'}\`)`,
    `- **SSH 远端靶机**: ${ssh ? `\`${ssh.username}@${ssh.host}:${ssh.port}\`` : '未配置（SSH 用例已跳过）'}`,
    `- **结果汇总**: 共 ${summary.total} 项 | 通过 **${summary.passed}** | 失败 **${summary.failed}** | 跳过 **${summary.skipped}**`,
    `- **产物目录**: \`${artifactDir}\``,
    '',
  ];

  if (result.error) {
    lines.push('## 全局运行错误', '', '```text', result.error, '```', '');
  }

  lines.push(
    '## 用例明细',
    '',
    '| 状态 | 套件 | 用例 ID | 名称 | 耗时 | 说明 / 错误 |',
    '| --- | --- | --- | --- | ---: | --- |',
  );

  const failedIds = [];
  for (const item of result.cases ?? []) {
    const icon = item.status === 'passed' ? 'PASS' : item.status === 'skipped' ? 'SKIP' : 'FAIL';
    if (item.status === 'failed') failedIds.push(item.id);
    const note = (item.error ?? item.skipReason ?? JSON.stringify(item.details ?? {}))
      .replace(/\r?\n/g, ' ')
      .replace(/\|/g, '\\|')
      .slice(0, 180);
    lines.push(
      `| **${icon}** | \`${item.suite}\` | \`${item.id}\` | ${item.title} | ${(item.durationMs / 1000).toFixed(1)}s | ${note} |`,
    );
  }

  if (failedIds.length > 0) {
    lines.push(
      '',
      '## 失败用例单跑复现命令',
      '',
      '```bash',
      `node scripts/verification/agent/verify-agent-conversation-e2e.mjs --case ${failedIds.join(',')}`,
      '```',
    );
  }

  lines.push('');
  return lines.join('\n');
}

function resolveWorkspaceSafePath(rootDir, relativePath) {
  assert(typeof relativePath === 'string' && relativePath.length > 0 && !path.isAbsolute(relativePath), 'Relative workspace path required');
  const resolved = path.resolve(rootDir, relativePath);
  assert(resolved.startsWith(rootDir + path.sep), 'Path escapes isolated E2E workspace');
  return resolved;
}

function printHelp() {
  console.log(`
ShellSpan Agent Conversation E2E Automated Test Suite

Usage:
  node scripts/verification/agent/verify-agent-conversation-e2e.mjs [options]

Options:
  --suite <all|core,terminal,files,advanced>  Suites to run (default: all)
  --case <id1,id2,...>                        Run specific case IDs
  --target <auto|local|ssh|both>              Target filter (default: auto)
  --env-file <path>                           Load env file (default: .env.local if present)
  --config <path>                             Load JSON config file (gitignored path recommended)
  --reuse-app-routes                          Reuse routes already configured in ShellSpan
  --route <routeId> --model <modelId>         Select specific route/model when reusing app routes
  --case-timeout <sec>                        Per-case timeout in seconds (default: 180)
  --timeout <sec>                             Total run timeout in seconds (default: 1200)
  --native-binary <path>                      Skip Cargo and run a prebuilt ShellSpan binary
  --keep-data                                 Keep isolated SHELLSPAN_DATA_DIR after run
  --list                                      List all 16 E2E test cases and exit
  --dry-run                                   Validate config & print run plan without launching Tauri
  --help                                      Show this help

Environment variables (put in gitignored .env.local):
  SHELLSPAN_E2E_PROVIDER        openai | anthropic | deepseek | minimax | kimi | qwen | glm | openrouter | ollama | generic
  SHELLSPAN_E2E_BASE_URL        Provider API base URL
  SHELLSPAN_E2E_API_KEY         Provider API key (never written to logs or reports)
  SHELLSPAN_E2E_MODEL           Model ID
  SHELLSPAN_E2E_SSH_HOST        Optional real SSH server hostname/IP
  SHELLSPAN_E2E_SSH_PORT        Optional SSH port (default: 22)
  SHELLSPAN_E2E_SSH_USERNAME    Optional SSH username
  SHELLSPAN_E2E_SSH_PASSWORD    Optional SSH password (or use SHELLSPAN_E2E_SSH_KEY_PATH)
  SHELLSPAN_E2E_SSH_KEY_PATH    Optional SSH private key path
  SHELLSPAN_E2E_SSH_REMOTE_DIR  Optional remote temp directory (default: /tmp/shellspan-agent-e2e)
`.trim());
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printHelp();
    return;
  }

  if (cli.list) {
    console.log('\nAvailable Agent Conversation E2E Test Cases:\n');
    for (const item of CASE_CATALOG) {
      const sshTag = item.requiresSsh ? '[SSH]' : '[LOCAL]';
      console.log(`  ${item.suite.padEnd(9)} ${sshTag.padEnd(8)} ${item.id.padEnd(38)} ${item.title}`);
    }
    console.log(`\nTotal: ${CASE_CATALOG.length} cases across ${E2E_SUITES.length} suites (${E2E_SUITES.join(', ')}).\n`);
    return;
  }

  // Load `.env.local` (or explicit --env-file) without overwriting existing process.env
  const envFilePath = cli.envFile
    ? path.resolve(cli.envFile)
    : path.join(REPOSITORY_ROOT, '.env.local');
  let fileEnv = {};
  if (existsSync(envFilePath)) {
    fileEnv = parseEnvFileContent(await readFile(envFilePath, 'utf8'));
  } else if (cli.envFile) {
    throw new Error(`Specified --env-file does not exist: ${envFilePath}`);
  }
  const mergedEnv = { ...fileEnv, ...process.env };

  let jsonConfig = null;
  if (cli.configPath) {
    const resolvedConfigPath = path.resolve(cli.configPath);
    jsonConfig = JSON.parse(await readFile(resolvedConfigPath, 'utf8'));
  }

  const selectedCases = selectCases(cli);
  assert(selectedCases.length > 0, 'No test cases matched the requested filters.');
  const { model, ssh, secrets } = resolveRuntimeEnvironment(mergedEnv, cli, jsonConfig);

  if (cli.dryRun) {
    console.log(
      redactSecrets(
        {
          dryRun: true,
          model: {
            reuseAppRoutes: model.reuseAppRoutes,
            presetId: model.presetId,
            adapterId: model.adapterId,
            baseUrl: model.baseUrl,
            modelId: model.modelId,
            hasApiKey: Boolean(model.apiKey),
          },
          ssh: ssh
            ? {
                host: ssh.host,
                port: ssh.port,
                username: ssh.username,
                authMethod: ssh.authMethod,
                remoteWorkDir: ssh.remoteWorkDir,
              }
            : null,
          selectedCases: selectedCases.map((c) => c.id),
          caseTimeoutMs: cli.caseTimeoutMs,
          totalTimeoutMs: cli.totalTimeoutMs,
        },
        secrets,
      ),
    );
    return;
  }

  const runId = randomUUID();
  const token = randomUUID();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const artifactDir = path.join(REPOSITORY_ROOT, 'artifacts/tests/agent-conversation-e2e', timestamp);
  const isolatedDataDir = path.join(artifactDir, 'data');
  const localWorkspaceDir = path.join(artifactDir, 'workspace');
  await mkdir(isolatedDataDir, { recursive: true });
  await mkdir(localWorkspaceDir, { recursive: true });

  const pagePath = 'src/components/ai/__tests__/agent-conversation-e2e.native.html';
  let resolveResult;
  let rejectResult;
  const resultPromise = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  let configServed = false;
  const server = await createServer({
    configFile: false,
    root: REPOSITORY_ROOT,
    logLevel: 'error',
    cacheDir: path.join(REPOSITORY_ROOT, 'node_modules/.vite-agent-e2e'),
    resolve: { alias: { '@': path.join(REPOSITORY_ROOT, 'src') } },
    optimizeDeps: { entries: [pagePath] },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'agent-conversation-e2e-bridge',
        configureServer(vite) {
          vite.middlewares.use(`/__e2e-config/${token}`, (request, response) => {
            if (request.method !== 'GET' || configServed) {
              response.statusCode = configServed ? 410 : 405;
              response.end();
              return;
            }
            configServed = true;
            response.setHeader('Content-Type', 'application/json');
            response.setHeader('Cache-Control', 'no-store');
            response.end(
              JSON.stringify({
                runId,
                caseIds: selectedCases.map((c) => c.id),
                caseTimeoutMs: cli.caseTimeoutMs,
                localWorkspaceDir,
                model,
                ...(ssh ? { ssh } : {}),
              }),
            );
          });

          vite.middlewares.use(`/__e2e-workspace/${token}`, async (request, response) => {
            if (request.method !== 'POST') {
              response.statusCode = 405;
              response.end();
              return;
            }
            try {
              const chunks = [];
              for await (const chunk of request) chunks.push(chunk);
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const fullPath = resolveWorkspaceSafePath(localWorkspaceDir, body.relativePath);
              response.setHeader('Content-Type', 'application/json');
              if (body.action === 'write') {
                await mkdir(path.dirname(fullPath), { recursive: true });
                await writeFile(fullPath, String(body.content ?? ''), 'utf8');
                response.end(JSON.stringify({ path: fullPath }));
              } else if (body.action === 'read') {
                const content = await readFile(fullPath, 'utf8');
                response.end(JSON.stringify({ content }));
              } else if (body.action === 'exists') {
                let exists = true;
                try {
                  await stat(fullPath);
                } catch (err) {
                  if (err.code === 'ENOENT') exists = false;
                  else throw err;
                }
                response.end(JSON.stringify({ exists }));
              } else if (body.action === 'remove') {
                await rm(fullPath, { force: true });
                response.end(JSON.stringify({ ok: true }));
              } else {
                response.statusCode = 400;
                response.end(JSON.stringify({ error: 'Unknown workspace action' }));
              }
            } catch (error) {
              response.statusCode = 500;
              response.end(redactSecrets(String(error), secrets));
            }
          });

          vite.middlewares.use(`/__e2e-progress/${token}`, async (request, response) => {
            if (request.method !== 'POST') {
              response.statusCode = 405;
              response.end();
              return;
            }
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            response.end('ok');
            try {
              const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (payload.event === 'case-start') {
                console.log(`\n[RUN ] ${payload.id} — ${payload.title}`);
              } else if (payload.event === 'case-end') {
                const r = payload.report;
                const tag = r.status === 'passed' ? 'PASS' : r.status === 'skipped' ? 'SKIP' : 'FAIL';
                const secs = (r.durationMs / 1000).toFixed(1);
                const extra = r.error ? ` :: ${r.error}` : r.skipReason ? ` :: ${r.skipReason}` : '';
                console.log(redactSecrets(`[${tag}] ${r.id} (${secs}s)${extra}`, secrets));
              } else if (payload.message) {
                console.log(redactSecrets(`[INFO] ${payload.message}`, secrets));
              }
            } catch {
              // Ignore malformed progress messages
            }
          });

          vite.middlewares.use(`/__e2e-result/${token}`, async (request, response) => {
            if (request.method !== 'POST') {
              response.statusCode = 405;
              response.end();
              return;
            }
            try {
              const chunks = [];
              for await (const chunk of request) chunks.push(chunk);
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              response.end('ok');
              resolveResult(parsed);
            } catch (error) {
              response.statusCode = 400;
              response.end();
              rejectResult(error);
            }
          });
        },
      },
    ],
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  });

  let child;
  let totalTimer;
  try {
    await server.listen();
    const address = server.httpServer.address();
    assert(address && typeof address !== 'string', 'Vite loopback server did not bind');
    const devUrl = `http://127.0.0.1:${address.port}/${pagePath}?token=${token}`;

    console.log(`Starting ShellSpan Agent Conversation E2E (${selectedCases.length} cases)...`);
    console.log(`Artifacts directory: ${artifactDir}`);

    const tauriConfig = JSON.stringify({
      identifier: model.reuseAppRoutes ? 'com.shellspan-dev' : 'com.shellspan.validation.agent-e2e',
      build: { beforeDevCommand: '', devUrl },
      app: {
        windows: [
          {
            label: 'main',
            title: 'ShellSpan Agent Conversation E2E',
            width: 1440,
            height: 900,
            minWidth: 1120,
            minHeight: 720,
            visible: true,
            focus: true,
          },
        ],
      },
    });

    const childEnv = {
      ...process.env,
      ...(model.reuseAppRoutes ? {} : { SHELLSPAN_DATA_DIR: isolatedDataDir }),
    };

    if (cli.nativeBinary) {
      child = spawn(path.resolve(cli.nativeBinary), [], {
        cwd: REPOSITORY_ROOT,
        env: childEnv,
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } else {
      const tauriArgs = [
        'exec',
        'tauri',
        'dev',
        '--no-watch',
        ...(process.platform === 'darwin'
          ? ['--runner', path.join(REPOSITORY_ROOT, 'scripts/dev/dev-cargo-runner.mjs')]
          : []),
        '--config',
        path.join(REPOSITORY_ROOT, 'src-tauri/tauri.dev.conf.json'),
        '--config',
        tauriConfig,
      ];
      child = spawn('pnpm', tauriArgs, {
        cwd: REPOSITORY_ROOT,
        env: childEnv,
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: process.platform !== 'win32',
      });
    }

    let stderrTail = '';
    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-8000);
    });
    child.once('error', (error) => rejectResult(error));
    child.once('exit', (code) => {
      rejectResult(
        new Error(
          `Tauri E2E app exited unexpectedly (code=${code}) before reporting results.\n${redactSecrets(stderrTail, secrets)}`,
        ),
      );
    });

    totalTimer = setTimeout(() => {
      rejectResult(
        new Error(
          `Agent Conversation E2E exceeded global timeout (${cli.totalTimeoutMs}ms).\n${redactSecrets(stderrTail, secrets)}`,
        ),
      );
    }, cli.totalTimeoutMs);

    const rawResult = await resultPromise;
    const sanitizedJsonText = redactSecrets(rawResult, secrets);
    const sanitizedResult = JSON.parse(sanitizedJsonText);

    const reportJsonPath = path.join(artifactDir, 'report.json');
    const reportMdPath = path.join(artifactDir, 'report.md');
    await writeFile(reportJsonPath, `${sanitizedJsonText}\n`, 'utf8');
    const markdown = redactSecrets(
      formatMarkdownReport({
        runId,
        timestamp,
        model,
        ssh,
        result: sanitizedResult,
        artifactDir,
      }),
      secrets,
    );
    await writeFile(reportMdPath, markdown, 'utf8');

    const { total, passed, failed, skipped } = sanitizedResult.summary ?? {
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
    };
    console.log(`\n========================================`);
    console.log(`Agent E2E Complete: ${passed}/${total} passed, ${failed} failed, ${skipped} skipped`);
    console.log(`Markdown report: ${reportMdPath}`);
    console.log(`JSON report:     ${reportJsonPath}`);
    console.log(`========================================\n`);

    if (!sanitizedResult.ok) {
      process.exitCode = 1;
    }
  } finally {
    clearTimeout(totalTimer);
    if (child?.pid && child.exitCode === null) {
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    await server.close();
    if (!cli.keepData) {
      await rm(isolatedDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
    await rm(localWorkspaceDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
