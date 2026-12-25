import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiToolRow, classifyAiTool } from '@/components/ai/workspace/ai-tool-presentation';
import { TooltipProvider } from '@/components/ui/tooltip';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { OPEN_AGENT_SESSION_EVENT, OPEN_CONNECTION_DRAFT_EVENT } from '@/lib/app-actions/types';
import { linkAppActionToTerminal, resetAppActionTerminalLinks } from '@/lib/app-actions/registry';
import type { AiConversationNodeOf } from '@/lib/ai/conversation-node';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useToastStore } from '@/stores/toastStore';

function createToolNode(overrides: Partial<AiConversationNodeOf<'tool'>>): AiConversationNodeOf<'tool'> {
  return {
    kind: 'tool',
    key: 'tool-app-1',
    sourceKind: 'agent',
    sessionId: 'session-1',
    turnId: null,
    stepId: null,
    firstSeq: 1,
    lastSeq: 2,
    callId: 'call-app-1',
    name: 'app_navigate',
    nativeName: null,
    title: 'Navigate ShellSpan UI',
    state: 'succeeded',
    effect: 'none',
    detailRef: { kind: 'agentTool', sessionId: 'session-1', callId: 'call-app-1' },
    evidenceRefs: [],
    target: null,
    idempotency: 'conditional',
    approval: null,
    input: { target: 'workbenchTab', workbenchTab: 'logs' },
    output: {
      actionId: 'app-act-1',
      cardId: 'app-card-1',
      cardKind: 'navigation',
      title: 'Open workbench/logs',
      action: {
        type: 'navigateSection',
        section: 'workbench',
        workbenchTab: 'logs',
      },
    },
    summary: 'Dispatched UI navigation: Open workbench/logs',
    error: null,
    durationMs: 12,
    timestamp: '2026-11-27T00:00:00.000Z',
    ...overrides,
  };
}

describe('App control tool presentation', () => {
  beforeAll(async () => {
    await initI18n('en-US');
  });

  beforeEach(() => {
    resetAppActionTerminalLinks();
    useAppStore.setState({
      activeSection: 'terminal',
      activeWorkbenchTab: 'connections',
      settingsDialogOpen: false,
    });
    useTerminalStore.setState({
      sessions: [],
      activeSessionId: null,
    });
    useToastStore.setState({ toasts: [] });
  });

  it('renders a non-expandable status row with a clickable inline Open button for succeeded app_navigate', () => {
    const { container } = render(<AiToolRow node={createToolNode({})} />);
    expect(container.querySelector('button.ai-tool-row')).toBeNull();
    const staticRow = container.querySelector('.ai-tool-row[data-ai-tool-static]');
    const actionBar = container.querySelector('[data-app-action-card]');
    expect(staticRow).not.toBeNull();
    expect(actionBar).not.toBeNull();
    expect(actionBar?.parentElement).toBe(staticRow?.parentElement);
    expect(staticRow).toHaveClass('flex-1', 'w-auto');

    const openButton = screen.getByRole('button', { name: /^Open$/ });
    expect(openButton).toHaveClass('ai-tool-app-action', 'gap-1');
    fireEvent.click(openButton);

    expect(useAppStore.getState().activeSection).toBe('workbench');
    expect(useAppStore.getState().activeWorkbenchTab).toBe('logs');
  });

  it('keeps failed app_navigate expandable so diagnostics stay inspectable', () => {
    const { container } = render(
      <AiToolRow
        node={createToolNode({
          state: 'failed',
          error: 'APP_ACTION_ROOT_ONLY: app_navigate can only be invoked by a root Session',
          output: null,
          summary: 'APP_ACTION_ROOT_ONLY',
        })}
      />,
    );
    const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    fireEvent.click(trigger!);
    expect(container.querySelector('[data-ai-tool-view="error"]')).toHaveTextContent('APP_ACTION_ROOT_ONLY');
  });

  it('renders a readable list for app_inspect without raw JSON or internal IDs across resources', async () => {
    const previousLocale = useAppStore.getState().locale;
    try {
      useAppStore.setState({ locale: 'zh-CN' });
      await initI18n('zh-CN');

      const { container, rerender } = render(
        <AiToolRow
          node={createToolNode({
            key: 'tool-inspect-profiles',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            input: { resource: 'profiles', limit: 20 },
            output: {
              resource: 'profiles',
              total: 7,
              items: [
                {
                  id: 'mwyo68qy-xio7jas',
                  name: 'prod-hk',
                  host: '172.16.0.102',
                  port: 22,
                  username: 'root',
                  authMethod: 'password',
                  hasJumpHost: true,
                  group: 'work',
                  favorite: false,
                  portForwardCount: 2,
                },
              ],
            },
            summary: 'Inspected 1 of 7 saved connection profiles',
          })}
        />,
      );

      const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement;
      expect(trigger).not.toBeNull();
      fireEvent.click(trigger);

      const surface = container.querySelector('[data-ai-tool-view="appInspect"]');
      expect(surface).not.toBeNull();
      expect(surface).toHaveAttribute('data-app-inspect-resource', 'profiles');
      expect(surface?.textContent).toContain('prod-hk');
      expect(surface?.textContent).toContain('root@172.16.0.102:22');
      expect(surface?.textContent).toContain('work');
      expect(surface?.textContent).toContain('密码');
      expect(surface?.textContent).toContain('跳板机');
      expect(surface?.textContent).toContain('2 条端口转发');
      expect(surface?.textContent).toContain('仅显示前 1 项（共 7 项）');
      expect(surface?.textContent).not.toContain('mwyo68qy-xio7jas');
      expect(surface?.textContent).not.toContain('"limit"');
      expect(container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-inspect-terminals',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            input: { resource: 'terminals' },
            output: {
              resource: 'terminals',
              total: 1,
              items: [
                {
                  sessionId: 'term-secret-9',
                  title: 'Web-01',
                  host: '10.0.0.8',
                  port: 22,
                  username: 'ops',
                  kind: 'ssh',
                  status: 'connected',
                },
              ],
            },
          })}
        />,
      );
      expect(container.textContent).toContain('Web-01');
      expect(container.textContent).toContain('ops@10.0.0.8:22');
      expect(container.textContent).toContain('SSH');
      expect(container.textContent).toContain('已连接');
      expect(container.textContent).not.toContain('term-secret-9');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-inspect-terminals-remote',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            input: { resource: 'terminals' },
            output: {
              resource: 'terminals',
              total: 1,
              items: [
                {
                  sessionId: 'term-secret-10',
                  title: 'Bastion',
                  host: '10.0.0.9',
                  port: 22,
                  username: 'root',
                  kind: 'remote',
                  status: 'connecting',
                },
              ],
            },
          })}
        />,
      );
      expect(container.textContent).toContain('Bastion');
      expect(container.textContent).toContain('远程');
      expect(container.textContent).toContain('连接中');
      expect(container.textContent).not.toContain('term-secret-10');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-inspect-forwards',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            input: { resource: 'portForwards' },
            output: {
              resource: 'portForwards',
              total: 1,
              items: [
                {
                  operationId: 'op-hidden-1',
                  profileId: 'prof-hidden-1',
                  configId: 'cfg-hidden-1',
                  name: 'Postgres Tunnel',
                  kind: 'local',
                  status: 'active',
                },
                {
                  operationId: 'op-hidden-2',
                  profileId: 'prof-hidden-2',
                  configId: 'cfg-hidden-2',
                  name: 'Redis Tunnel',
                  kind: 'remote',
                  status: 'failed',
                },
              ],
            },
          })}
        />,
      );
      expect(container.textContent).toContain('Postgres Tunnel');
      expect(container.textContent).toContain('本地转发');
      expect(container.textContent).toContain('运行中');
      expect(container.textContent).toContain('Redis Tunnel');
      expect(container.textContent).toContain('远程转发');
      expect(container.textContent).toContain('失败');
      expect(container.textContent).not.toContain('op-hidden-1');
      expect(container.textContent).not.toContain('op-hidden-2');
      expect(container.textContent).not.toContain('prof-hidden-1');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-inspect-sessions',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            input: { resource: 'sessions' },
            output: {
              resource: 'sessions',
              total: 1,
              items: [
                {
                  sessionId: 'sess-hidden-1',
                  title: '服务器加固',
                  status: 'running',
                  ended: false,
                  archived: true,
                  isRoot: true,
                  targetLabel: 'root@8.216.9.10',
                },
              ],
            },
          })}
        />,
      );
      expect(container.textContent).toContain('服务器加固');
      expect(container.textContent).toContain('root@8.216.9.10');
      expect(container.textContent).toContain('运行中');
      expect(container.textContent).toContain('已归档');
      expect(container.textContent).not.toContain('sess-hidden-1');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-inspect-ai-providers',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            summary: 'Inspected 2 of 2 configured AI providers',
            input: { resource: 'aiProviders', limit: 50 },
            output: {
              resource: 'aiProviders',
              total: 2,
              items: [
                {
                  id: 'route-be6e2b7c-95ba-4b6a-9638-cecf3347d725',
                  displayName: 'OpenRouter',
                  presetId: 'openrouter',
                  adapterId: 'chat-completions',
                  baseUrl: 'https://openrouter.ai/api/v1',
                  defaultModel: 'z-ai/glm-5.3:free',
                  hasApiKey: true,
                  isDefaultRoute: false,
                  models: ['google/gemma-4-26b-a4b-it:free', 'z-ai/glm-5.3:free'],
                },
                {
                  id: 'route-default-1',
                  displayName: 'MiniMax',
                  presetId: 'minimax',
                  adapterId: 'chat-completions',
                  baseUrl: 'https://api.minimax.chat/v1',
                  defaultModel: 'MiniMax-M4',
                  hasApiKey: false,
                  isDefaultRoute: true,
                  models: ['MiniMax-M4'],
                },
              ],
            },
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('AI 模型服务（2 项）');
      expect(container.querySelector('[data-ai-tool-view="appInspect"]')).not.toBeNull();
      expect(container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();
      expect(container.querySelector('.ai-io-card')).toBeNull();
      expect(container.textContent).toContain('OpenRouter');
      expect(container.textContent).toContain('z-ai/glm-5.3:free');
      expect(container.textContent).toContain('2 个模型');
      expect(container.textContent).toContain('已配置密钥');
      expect(container.textContent).toContain('MiniMax');
      expect(container.textContent).toContain('默认');
      expect(container.textContent).toContain('未配置密钥');
      expect(container.textContent).not.toContain('route-be6e2b7c');
      expect(container.textContent).not.toContain('chat-completions');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-inspect-empty',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            input: { resource: 'profiles' },
            output: { resource: 'profiles', total: 0, items: [] },
          })}
        />,
      );
      expect(container.querySelector('[data-app-inspect-empty]')).toHaveTextContent('暂无匹配项');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-inspect-running',
            name: 'app_inspect',
            state: 'running',
            input: { resource: 'profiles' },
            output: null,
          })}
        />,
      );
      expect(container.querySelector('button.ai-tool-row')).toBeNull();
      expect(container.querySelector('.ai-tool-row[data-ai-tool-static]')).not.toBeNull();

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-navigate-running',
            name: 'app_navigate',
            state: 'running',
            input: { target: 'workbenchTab', workbenchTab: 'logs' },
            output: null,
          })}
        />,
      );
      expect(container.querySelector('button.ai-tool-row')).toBeNull();
      expect(container.querySelector('.ai-tool-row[data-ai-tool-static]')).not.toBeNull();
    } finally {
      await act(async () => {
        useAppStore.setState({ locale: 'en-US' });
        await initI18n('en-US');
      });
    }
  });

  it('extracts untrustedExcerpt instead of dumping protocol JSON when read_tool_result is rendered directly', () => {
    const { container } = render(
      <AiToolRow
        node={createToolNode({
          key: 'tool-read-excerpt',
          name: 'read_tool_result',
          title: null,
          summary: 'Read stored tool result range',
          input: { artifactId: `artifact-${'b'.repeat(32)}`, offset: 0 },
          output: {
            artifactRef: `artifact-${'b'.repeat(32)}`,
            hasMore: true,
            maxBytes: 8192,
            nextOffset: 8192,
            offset: 0,
            readBytes: 8192,
            sha256: 'c'.repeat(64),
            sizeBytes: 12090,
            untrustedExcerpt: 'fail2ban-client status sshd\nCurrently banned: 2',
          },
        })}
      />,
    );
    const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement;
    fireEvent.click(trigger);
    expect(container.textContent).toContain('fail2ban-client status sshd');
    expect(container.textContent).toContain('Currently banned: 2');
    expect(container.textContent).not.toContain('sha256');
    expect(container.textContent).not.toContain('artifactRef');
  });

  it('classifies write_process_input as terminal instead of file write', () => {
    expect(classifyAiTool('write_process_input')).toBe('terminal');
    expect(classifyAiTool('provider.tool', 'write_process_input')).toBe('terminal');
  });

  it('renders a readable TransferSurface for transfer_file without exposing digests or checkpoint IDs', async () => {
    try {
      useAppStore.setState({ locale: 'zh-CN' });
      await initI18n('zh-CN');

      const { container, rerender } = render(
        <AiToolRow
          node={createToolNode({
            key: 'tool-transfer-1',
            name: 'transfer_file',
            nativeName: 'transfer_file',
            title: null,
            input: {
              direction: 'upload',
              sourcePath: '/tmp/nginx.conf',
              destinationPath: '/etc/nginx/conf.d/app.conf',
              expectedSha256: 'deadbeef'.repeat(8),
            },
            output: {
              direction: 'upload',
              sourcePath: '/tmp/nginx.conf',
              destinationPath: '/etc/nginx/conf.d/app.conf',
              bytesTransferred: 4096,
              sha256: 'deadbeef'.repeat(8),
              checkpointId: 'ckpt-secret-42',
              verified: true,
            },
            summary: 'Transferred the file with native SFTP and verified its digest.',
          })}
        />,
      );

      expect(container.querySelector('.ai-disclosure-title')).toHaveTextContent('文件传输');
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('上传 · /etc/nginx/conf.d/app.conf');

      const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement;
      fireEvent.click(trigger);
      const surface = container.querySelector('[data-ai-tool-view="transfer"]');
      expect(surface).not.toBeNull();
      expect(surface?.textContent).toContain('上传');
      expect(surface?.textContent).toContain('4.0 KB');
      expect(surface?.textContent).toContain('校验通过');
      expect(surface?.textContent).toContain('/tmp/nginx.conf');
      expect(surface?.textContent).toContain('/etc/nginx/conf.d/app.conf');
      expect(surface?.textContent).not.toContain('deadbeef');
      expect(surface?.textContent).not.toContain('ckpt-secret-42');
      expect(container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-transfer-running',
            name: 'transfer_file',
            state: 'running',
            input: { direction: 'download', sourcePath: '/var/log/app.log', destinationPath: './app.log' },
            output: null,
          })}
        />,
      );
      expect(container.querySelector('button.ai-tool-row')).toBeNull();
      expect(container.querySelector('.ai-tool-row[data-ai-tool-static]')).not.toBeNull();
    } finally {
      await act(async () => {
        useAppStore.setState({ locale: 'en-US' });
        await initI18n('en-US');
      });
    }
  });

  it('renders inspect/cancel subagent and fleet tools as static rows on success and expandable on failure', async () => {
    try {
      useAppStore.setState({ locale: 'zh-CN' });
      await initI18n('zh-CN');

      const { container, rerender } = render(
        <AiToolRow
          node={createToolNode({
            key: 'tool-inspect-sub',
            name: 'inspect_child_agent',
            nativeName: 'inspect_child_agent',
            title: 'Agent orchestration',
            input: { childSessionId: 'child-uuid-1' },
            output: { snapshot: { status: 'completed', header: { sessionId: 'child-uuid-1', goal: 'Check logs' } } },
            summary: 'Check logs',
          })}
        />,
      );
      expect(container.querySelector('button.ai-tool-row')).toBeNull();
      expect(container.querySelector('.ai-tool-row[data-ai-tool-static]')).not.toBeNull();
      expect(container.textContent).not.toContain('child-uuid-1');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-fleet-plan',
            name: 'fleet_plan',
            nativeName: 'fleet_plan',
            title: 'Agent orchestration',
            input: { goal: 'Rotate certs', targets: ['host-1', 'host-2'] },
            output: { fleetId: 'fleet-hidden-1', status: 'planned' },
            summary: 'Fleet plan committed',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-title')).toHaveTextContent('规划批量执行');
      expect(container.querySelector('button.ai-tool-row')).toBeNull();
      expect(container.querySelector('.ai-tool-row[data-ai-tool-static]')).not.toBeNull();
      expect(container.textContent).not.toContain('fleet-hidden-1');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-fleet-fail',
            name: 'fleet_abort',
            nativeName: 'fleet_abort',
            state: 'failed',
            error: 'FLEET_NOT_FOUND',
            output: null,
            summary: 'FLEET_NOT_FOUND',
          })}
        />,
      );
      const failTrigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement | null;
      expect(failTrigger).not.toBeNull();
      fireEvent.click(failTrigger!);
      expect(container.querySelector('[data-ai-tool-view="error"]')).toHaveTextContent('FLEET_NOT_FOUND');
    } finally {
      await act(async () => {
        useAppStore.setState({ locale: 'en-US' });
        await initI18n('en-US');
      });
    }
  });

  it('renders a clean SkillToolSurface for standalone skill tool results without raw JSON', async () => {
    try {
      useAppStore.setState({ locale: 'zh-CN' });
      await initI18n('zh-CN');

      const { container } = render(
        <AiToolRow
          node={createToolNode({
            key: 'tool-skill-standalone',
            name: 'skill',
            nativeName: 'skill',
            title: 'Load Skill',
            summary: 'Loaded Skill node-todo-app',
            input: { name: 'node-todo-app' },
            output: {
              name: 'node-todo-app',
              instructions: '\n# Node.js Todo 应用脚手架\n\n使用内置模块实现。',
              provenance: {
                relativePath: '.agents/skills/node-todo-app/SKILL.md',
                fileHash: 'secret-file-hash',
                catalogRevision: 'secret-catalog-rev',
              },
              renderedHash: 'secret-rendered-hash',
            },
          })}
        />,
      );

      expect(container.querySelector('.ai-disclosure-title')).toHaveTextContent('加载技能');
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('/node-todo-app');
      expect(container.textContent).not.toContain('Loaded Skill');

      const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement;
      fireEvent.click(trigger);

      const surface = container.querySelector('[data-ai-tool-view="skill"]');
      expect(surface).not.toBeNull();
      expect(surface?.textContent).toContain('# Node.js Todo 应用脚手架');
      expect(surface?.textContent).toContain('.agents/skills/node-todo-app/SKILL.md');
      expect(surface?.textContent).not.toContain('secret-file-hash');
      expect(surface?.textContent).not.toContain('secret-rendered-hash');
      expect(surface?.textContent).not.toContain('"instructions"');
      expect(container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();
    } finally {
      await act(async () => {
        useAppStore.setState({ locale: 'en-US' });
        await initI18n('en-US');
      });
    }
  });

  it('renders call_mcp_tool in a unified McpSurface with localized title, concise summary, and unwrapped MCP content', async () => {
    try {
      useAppStore.setState({ locale: 'zh-CN' });
      await initI18n('zh-CN');

      const { container } = render(
        <AiToolRow
          node={createToolNode({
            key: 'tool-mcp-1',
            name: 'call_mcp_tool',
            nativeName: 'call_mcp_tool',
            title: 'cloudflare.list_firewall_rules',
            summary: 'cloudflare.list_firewall_rules',
            input: {
              serverId: 'cloudflare',
              toolName: 'list_firewall_rules',
              arguments: { zone: 'example.com' },
            },
            output: {
              content: [{ type: 'text', text: 'matched: 2\n- block-ssh-scanner\n- rate-limit-login' }],
            },
          })}
        />,
      );

      expect(container.querySelector('.ai-disclosure-title')).toHaveTextContent('MCP 工具');
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('cloudflare / list_firewall_rules');

      const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement;
      fireEvent.click(trigger);

      const surface = container.querySelector('[data-ai-tool-view="mcp"]');
      expect(surface).not.toBeNull();
      expect(surface?.querySelector('[data-mcp-arguments]')).toHaveTextContent('zone');
      expect(surface?.querySelector('[data-mcp-arguments]')).toHaveTextContent('example.com');
      expect(surface?.textContent).toContain('block-ssh-scanner');
      expect(surface?.textContent).not.toContain('"serverId"');
      expect(surface?.textContent).not.toContain('"type": "text"');
      expect(container.querySelector('[data-ai-tool-view="generic"]')).toBeNull();

      const { container: failedContainer } = render(
        <AiToolRow
          node={createToolNode({
            key: 'tool-mcp-failed',
            name: 'call_mcp_tool',
            nativeName: 'call_mcp_tool',
            state: 'failed',
            summary: '',
            error: 'MCP timeout',
            input: { serverId: 'cloudflare', toolName: 'list_firewall_rules' },
            output: null,
          })}
        />,
      );
      expect(failedContainer.querySelector('.ai-disclosure-summary')).toHaveTextContent('cloudflare / list_firewall_rules');
    } finally {
      await act(async () => {
        useAppStore.setState({ locale: 'en-US' });
        await initI18n('en-US');
      });
    }
  });

  it('renders an Open draft form button for app_propose_action results', () => {
    const draftListener = vi.fn();
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    document.addEventListener(OPEN_CONNECTION_DRAFT_EVENT, draftListener);
    try {
      render(
        <AiToolRow
          node={createToolNode({
            name: 'app_propose_action',
            title: 'Propose ShellSpan form draft',
            output: {
              proposalId: 'app-prop-1',
              actionId: 'app-act-2',
              cardId: 'app-card-2',
              kind: 'connectionProfile',
              summary: 'Add staging server',
              action: {
                type: 'openProposalDraft',
                proposalId: 'app-prop-1',
                kind: 'connectionProfile',
                draft: { name: 'Staging', host: '10.0.1.9', port: 22, username: 'deploy' },
              },
            },
          })}
        />,
      );
      const button = screen.getByRole('button', { name: /open draft form|打开草稿表单/i });
      fireEvent.click(button);
      expect(draftListener).toHaveBeenCalledTimes(1);
    } finally {
      window.requestAnimationFrame = originalRaf;
      document.removeEventListener(OPEN_CONNECTION_DRAFT_EVENT, draftListener);
    }
  });

  it('renders an Open session button for app_session results and dispatches openAgentSession', () => {
    const sessionListener = vi.fn();
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    window.addEventListener(OPEN_AGENT_SESSION_EVENT, sessionListener);
    try {
      render(
        <AiToolRow
          node={createToolNode({
            name: 'app_session',
            title: 'Manage ShellSpan AI session',
            output: {
              sessionAction: 'create',
              sessionId: 'session-new-1',
              title: 'Inspect slow queries',
              started: true,
              promptQueued: true,
              focused: false,
              action: {
                type: 'openAgentSession',
                agentSessionId: 'session-new-1',
              },
            },
          })}
        />,
      );
      const button = screen.getByRole('button', { name: /^Open session$/ });
      const statusEl = screen.getByText('Running').closest('[data-app-session-status="running"]');
      expect(statusEl).not.toBeNull();
      expect(statusEl).toHaveClass('ai-subagent-row-meta', 'gap-1');
      expect(statusEl).not.toHaveAttribute('data-slot', 'badge');
      fireEvent.click(button);
      expect(sessionListener).toHaveBeenCalledTimes(1);
    } finally {
      window.requestAnimationFrame = originalRaf;
      window.removeEventListener(OPEN_AGENT_SESSION_EVENT, sessionListener);
    }
  });

  it('focuses an already-active terminal with deduplicated feedback and warns when closed', () => {
    const focusSpy = vi.fn();
    const registrySpy = vi.spyOn(terminalRegistry, 'get').mockReturnValue({
      focus: focusSpy,
    } as never);
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    try {
      useTerminalStore.setState({
        sessions: [
          {
            sessionId: 'term-1',
            title: '175.178.66.45',
            host: '175.178.66.45',
            port: 22,
            username: 'admin',
            status: 'connected',
          },
        ],
        activeSessionId: 'term-1',
      });

      const { rerender } = render(
        <AiToolRow
          node={createToolNode({
            input: { target: 'terminal', terminalSessionId: 'term-1' },
            output: {
              actionId: 'app-act-term-1',
              cardId: 'app-card-term-1',
              cardKind: 'terminal',
              title: 'Focus terminal',
              subtitle: '175.178.66.45',
              action: {
                type: 'focusTerminal',
                terminalSessionId: 'term-1',
              },
            },
            summary: 'Dispatched UI navigation: Focus terminal (175.178.66.45)',
          })}
        />,
      );

      const openButton = screen.getByRole('button', { name: /^Open$/ });
      fireEvent.click(openButton);
      fireEvent.click(openButton);

      expect(focusSpy).toHaveBeenCalledTimes(2);
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          variant: 'info',
          message: 'Focused terminal: 175.178.66.45',
        }),
      ]);

      useToastStore.setState({ toasts: [] });
      useTerminalStore.setState({ sessions: [], activeSessionId: null });
      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-term-missing',
            input: { target: 'terminal', terminalSessionId: 'term-missing' },
            output: {
              actionId: 'app-act-term-missing',
              cardId: 'app-card-term-missing',
              cardKind: 'terminal',
              title: 'Focus terminal',
              subtitle: '175.178.66.45',
              action: {
                type: 'focusTerminal',
                terminalSessionId: 'term-missing',
              },
            },
            summary: 'Dispatched UI navigation: Focus terminal (175.178.66.45)',
          })}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /^Open$/ }));
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          variant: 'info',
          message: 'Target terminal is closed or unavailable',
        }),
      ]);
    } finally {
      window.requestAnimationFrame = originalRaf;
      registrySpy.mockRestore();
    }
  });

  it('formats concise localized summaries for app control tools without raw prefixes or IDs', async () => {
    const previousLocale = useAppStore.getState().locale;
    try {
      useAppStore.setState({ locale: 'zh-CN' });
      await initI18n('zh-CN');
      const { container, rerender } = render(
        <AiToolRow
          node={createToolNode({
            input: { target: 'workbenchTab', workbenchTab: 'connections' },
            output: {
              actionId: 'app-act-nav',
              cardId: 'app-card-nav',
              cardKind: 'navigation',
              title: 'Open workbench/connections',
              action: {
                type: 'navigateSection',
                section: 'workbench',
                workbenchTab: 'connections',
              },
            },
            summary: 'Dispatched UI navigation: Open workbench/connections',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('工作台 / 连接管理');
      expect(container.textContent).not.toContain('Dispatched UI navigation');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-inspect-1',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            input: { resource: 'profiles' },
            output: { resource: 'profiles', total: 3, items: [{ id: '1' }, { id: '2' }, { id: '3' }] },
            summary: 'Inspected 3 of 3 saved connection profiles',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('已保存连接（3 项）');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-inspect-2',
            name: 'app_inspect',
            title: 'Inspect ShellSpan workspace',
            input: { resource: 'terminals', limit: 1 },
            output: { resource: 'terminals', total: 5, items: [{ sessionId: 'term-1' }] },
            summary: 'Inspected 1 of 5 open terminal sessions',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('已打开终端（5 项）');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-nav-host-tool',
            input: { target: 'hostTool', profileId: 'prof-secret-id', hostTool: 'overview' },
            output: {
              actionId: 'app-act-host',
              cardId: 'app-card-host',
              cardKind: 'hostTool',
              title: 'Open host tool (overview)',
              subtitle: 'prof-secret-id',
              action: { type: 'openHostTool', profileId: 'prof-secret-id', tool: 'overview' },
            },
            summary: 'Dispatched UI navigation: Open host tool (overview) (prof-secret-id)',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('主机概览');
      expect(container.querySelector('.ai-disclosure-summary')?.textContent).not.toContain('prof-secret-id');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-nav-agent-security',
            input: { target: 'hostTool', profileId: 'prof-secret-id', hostTool: 'agentSecurity' },
            output: {
              actionId: 'app-act-sec',
              cardId: 'app-card-sec',
              cardKind: 'hostTool',
              title: 'Open Agent Security (Prod)',
              subtitle: 'prof-secret-id',
              action: { type: 'openHostTool', profileId: 'prof-secret-id', tool: 'agentSecurity' },
            },
            summary: 'Dispatched UI navigation: Open Agent Security (Prod) (prof-secret-id)',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('Agent 安全');
      expect(container.querySelector('.ai-disclosure-summary')?.textContent).not.toContain('prof-secret-id');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-nav-sftp',
            input: { target: 'sftpPath', profileId: 'prof-1', path: '/var/log/nginx' },
            output: {
              actionId: 'app-act-sftp',
              cardId: 'app-card-sftp',
              cardKind: 'sftpPath',
              title: 'Open SFTP prod',
              subtitle: '/var/log/nginx',
              action: { type: 'openSftpPath', profileId: 'prof-1', path: '/var/log/nginx' },
            },
            summary: 'Dispatched UI navigation: Open SFTP prod (/var/log/nginx)',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('SFTP · prod (/var/log/nginx)');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-terminal',
            name: 'app_terminal',
            title: 'Manage ShellSpan terminal',
            input: { action: 'openLocal' },
            output: {
              actionId: 'app-act-local',
              cardId: 'app-card-local',
              cardKind: 'terminal',
              title: 'Open local terminal',
              action: { type: 'openLocalTerminal' },
            },
            summary: 'Dispatched terminal action: Open local terminal',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('本地终端');

      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-session',
            name: 'app_session',
            title: 'Manage ShellSpan AI session',
            input: { action: 'create', title: '排查慢查询' },
            output: {
              sessionAction: 'create',
              sessionId: 'session-new-2',
              title: '排查慢查询',
              action: { type: 'openAgentSession', agentSessionId: 'session-new-2' },
            },
            summary: "Created and started independent AI session '排查慢查询' (session-new-2)",
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('新建会话 · 排查慢查询');

      await act(async () => {
        useAppStore.setState({ locale: 'en-US' });
        await initI18n('en-US');
      });
      rerender(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-nav-settings-en',
            input: { target: 'settings', settingsSection: 'appearance' },
            output: {
              actionId: 'app-act-settings',
              cardId: 'app-card-settings',
              cardKind: 'navigation',
              title: 'Open settings/appearance',
              action: { type: 'navigateSettings', settingsSection: 'appearance' },
            },
            summary: 'Dispatched UI navigation: Open settings/appearance',
          })}
        />,
      );
      expect(container.querySelector('.ai-disclosure-summary')).toHaveTextContent('Settings / Appearance');
    } finally {
      await act(async () => {
        useAppStore.setState({ locale: 'en-US' });
        await initI18n('en-US');
      });
    }
  });

  it('shows a tooltip when a collapsed tool summary is truncated and wraps the summary when expanded', async () => {
    const longSummary = 'inspect-service-health-and-collect-extended-diagnostics-from-production-cluster-node-01';
    const { container } = render(
      <TooltipProvider delay={0}>
        <AiToolRow
          node={createToolNode({
            key: 'tool-long-summary',
            name: 'custom_check',
            title: 'Custom check',
            input: { summary: longSummary },
            output: { ok: true },
            summary: longSummary,
          })}
        />
      </TooltipProvider>,
    );

    const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement;
    const mainEl = container.querySelector('.ai-tool-row-main') as HTMLSpanElement;
    const summaryEl = container.querySelector('.ai-disclosure-summary') as HTMLSpanElement;
    expect(mainEl).toHaveClass('flex', 'items-center');
    expect(summaryEl).toHaveClass('truncate');

    Object.defineProperty(summaryEl, 'clientWidth', { configurable: true, value: 120 });
    Object.defineProperty(summaryEl, 'scrollWidth', { configurable: true, value: 360 });

    fireEvent.mouseEnter(trigger);
    fireEvent.focus(trigger);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent(longSummary);
    });

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveClass('items-start');
    expect(mainEl).toHaveClass('block', 'pl-1', '-indent-1');
    expect(mainEl).not.toHaveClass('flex');
    expect(mainEl.firstElementChild).toHaveClass('indent-0');
    expect(summaryEl).not.toHaveClass('truncate');
    expect(summaryEl).toHaveClass('inline', 'whitespace-normal');
    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    });
  });

  it('does not show a tooltip when a collapsed tool summary fits without truncation', async () => {
    const shortSummary = 'short summary';
    const { container } = render(
      <TooltipProvider delay={0}>
        <AiToolRow
          node={createToolNode({
            key: 'tool-short-summary',
            name: 'custom_check',
            title: 'Custom check',
            input: { summary: shortSummary },
            output: { ok: true },
            summary: shortSummary,
          })}
        />
      </TooltipProvider>,
    );

    const trigger = container.querySelector('button.ai-tool-row') as HTMLButtonElement;
    const summaryEl = container.querySelector('.ai-disclosure-summary') as HTMLSpanElement;
    Object.defineProperty(summaryEl, 'clientWidth', { configurable: true, value: 240 });
    Object.defineProperty(summaryEl, 'scrollWidth', { configurable: true, value: 90 });

    fireEvent.mouseEnter(trigger);
    fireEvent.focus(trigger);
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
  });

  it('focuses the linked terminal for app_terminal connectProfile and reconnects only after it is closed', async () => {
    const previousLocale = useAppStore.getState().locale;
    const focusSpy = vi.fn();
    const registrySpy = vi.spyOn(terminalRegistry, 'get').mockReturnValue({
      focus: focusSpy,
    } as never);
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    const connectListener = vi.fn((event: Event) => {
      const detail = (event as CustomEvent<{
        profileId?: string;
        onAttemptStarted?: (attemptId: string) => void;
      }>).detail;
      useTerminalStore.getState().beginConnectionAttempt({
        title: '175.178.66.45',
        host: '175.178.66.45',
        port: 22,
        username: 'admin',
        profileId: detail.profileId,
      }, 'term-admin-reconnected');
      detail.onAttemptStarted?.('term-admin-reconnected');
    });
    document.addEventListener('shellspan:connect-profile', connectListener);

    try {
      await act(async () => {
        useAppStore.setState({ locale: 'en-US' });
        await initI18n('en-US');
      });
      useProfileStore.setState({
        profiles: [
          {
            id: 'prof-admin',
            name: '175.178.66.45',
            host: '175.178.66.45',
            port: 22,
            username: 'admin',
            authMethod: 'password',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        initialized: true,
      });
      useTerminalStore.setState({
        sessions: [
          {
            sessionId: 'term-root',
            title: '175.178.66.45',
            host: '175.178.66.45',
            port: 22,
            username: 'root',
            profileId: 'prof-root',
            status: 'connected',
          },
          {
            sessionId: 'term-admin',
            title: '175.178.66.45',
            host: '175.178.66.45',
            port: 22,
            username: 'admin',
            profileId: 'prof-admin',
            status: 'connected',
          },
        ],
        activeSessionId: 'term-root',
      });
      linkAppActionToTerminal('app-act-admin', 'term-admin');

      render(
        <AiToolRow
          node={createToolNode({
            key: 'tool-app-connect-admin',
            name: 'app_terminal',
            title: 'Manage ShellSpan terminal',
            input: { action: 'openProfile', profileId: 'prof-admin' },
            output: {
              actionId: 'app-act-admin',
              cardId: 'app-card-admin',
              cardKind: 'terminal',
              title: 'Connect SSH terminal',
              subtitle: '175.178.66.45 (admin@175.178.66.45:22)',
              action: {
                type: 'connectTerminalProfile',
                profileId: 'prof-admin',
              },
            },
            summary: 'Dispatched terminal action: Connect SSH terminal (175.178.66.45)',
          })}
        />,
      );

      // Linked terminal is open: button says "Go to terminal" and focuses it instead of opening a new connection.
      const goToButton = screen.getByRole('button', { name: /^Go to terminal$/ });
      fireEvent.click(goToButton);
      expect(connectListener).not.toHaveBeenCalled();
      expect(useTerminalStore.getState().activeSessionId).toBe('term-admin');
      expect(focusSpy).toHaveBeenCalledTimes(1);

      // Clicking again while already active shows deduplicated feedback and still does not reconnect.
      fireEvent.click(goToButton);
      fireEvent.click(goToButton);
      expect(connectListener).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          variant: 'info',
          message: 'Focused terminal: 175.178.66.45',
        }),
      ]);

      // Closing the linked terminal switches the button to "Reconnect" (and localized "重新连接" in zh-CN).
      act(() => {
        useTerminalStore.getState().removeSession('term-admin');
      });
      const reconnectButton = screen.getByRole('button', { name: /^Reconnect$/ });
      await act(async () => {
        useAppStore.setState({ locale: 'zh-CN' });
        await initI18n('zh-CN');
      });
      expect(screen.getByRole('button', { name: /^重新连接$/ })).toBe(reconnectButton);
      fireEvent.click(reconnectButton);
      expect(connectListener).toHaveBeenCalledTimes(1);

      // Once reconnected and re-linked, the button returns to "前往终端" and stops reconnecting.
      const reLinkedButton = screen.getByRole('button', { name: /^前往终端$/ });
      fireEvent.click(reLinkedButton);
      expect(connectListener).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        useAppStore.setState({ locale: previousLocale });
        await initI18n(previousLocale);
      });
      window.requestAnimationFrame = originalRaf;
      document.removeEventListener('shellspan:connect-profile', connectListener);
      registrySpy.mockRestore();
    }
  });
});
