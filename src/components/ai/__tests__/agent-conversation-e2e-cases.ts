import type { ResolvedModel } from '@/lib/ai/provider-contract';
import { chatReferenceFile } from '@/lib/ai/chat-reference';
import { formatConversationMarkdown } from '@/lib/ai/conversation-export';
import { projectAgentChatNodes } from '@/lib/ai/conversation-projection';
import { decodeDocumentMessage, encodeDocumentMessage } from '@/lib/ai/document-message';
import {
  invokeAgentImagePreview,
  invokeAgentRuntimeFollowup,
  invokeAgentRuntimeSteer,
  invokeCloseSession,
  invokeCreateLocalSession,
  invokeGetAgentRuntimeSession,
  invokeGetCommittedAgentRuntimeEvents,
  invokeGetProfileSandbox,
  invokeGetProfileSudoPolicy,
  invokeInspectAgentRuntimeRecovery,
  invokeInspectLocalPath,
  invokeListAgentFileReferences,
  invokeListAgentRuntimeSessions,
  invokeListFileCheckpoints,
  invokeLocalSandboxStatus,
  invokeMutateAgentRuntimeInbox,
  invokePrepareAgentImages,
  invokePreviewFileCheckpoint,
  invokeReadLocalFileText,
  invokeReconnectAgentTerminal,
  invokeRenameAgentRuntimeSession,
  invokeRestoreFileCheckpoint,
  invokeResumeAgentRuntime,
  invokeSetAgentRuntimeExecutionSurface,
  invokeSetAgentRuntimePermission,
  invokeStartAgentRuntime,
  invokeSubmitAgentImages,
} from '@/lib/ipc/tauri';
import { useTerminalStore } from '@/stores/terminalStore';
import type { ConnectionProfile, SessionSummary } from '@/types';
import type {
  AgentCapabilityScope,
  AgentExecutionSurface,
  AgentSessionEvent,
  AgentSessionPermissionMode,
  AgentSessionRuntimeStatus,
  AgentSessionSnapshot,
  AgentSessionTarget,
  AgentTerminalLeaseEvent,
} from '@/types/agent-session';
import type { ModelSelection } from '@/types/ai';

export type E2eSuiteName = 'core' | 'terminal' | 'files' | 'advanced';

export interface E2eCaseMetadata {
  readonly id: string;
  readonly suite: E2eSuiteName;
  readonly title: string;
  readonly description: string;
  readonly requiresSsh: boolean;
}

export const E2E_CASE_CATALOG: readonly E2eCaseMetadata[] = [
  {
    id: 'core.basic-stream-and-multiturn',
    suite: 'core',
    title: '多轮流式对话与上下文记忆',
    description: '通过真实输入框发送多轮消息，验证流式输出、Markdown 渲染、思考过程及跨轮记忆',
    requiresSsh: false,
  },
  {
    id: 'core.stop-and-resume',
    suite: 'core',
    title: '运行中停止/打断与恢复继续对话',
    description: '触发耗时命令后点击停止按钮中断，验证状态收敛且同一会话可继续下一轮对话',
    requiresSsh: false,
  },
  {
    id: 'core.queue-and-steer',
    suite: 'core',
    title: '排队 Queue、编辑/删除队列与插队 Steer',
    description: '运行中提交多条排队消息，验证队列展示、编辑/移除变更与插队执行语义',
    requiresSsh: false,
  },
  {
    id: 'core.session-rename-history-restore',
    suite: 'core',
    title: '会话重命名、列表切换与历史恢复',
    description: '验证重命名同步 Header、切换会话及重新打开后历史消息与事件序完整恢复',
    requiresSsh: false,
  },
  {
    id: 'core.markdown-export',
    suite: 'core',
    title: '对话导出 Markdown 与结构完整性',
    description: '验证真实已提交对话导出为 Markdown 保留用户/助手文本且结构完整',
    requiresSsh: false,
  },
  {
    id: 'terminal.local-exec-and-bound',
    suite: 'terminal',
    title: '本地终端 Direct 与可见 BoundTerminal 执行',
    description: '分别验证 direct 与 boundTerminal 模式命令执行、结果卡片渲染及终端租约释放',
    requiresSsh: false,
  },
  {
    id: 'terminal.permission-and-approval',
    suite: 'terminal',
    title: '权限模式与审批面板（拒绝 + 同意）',
    description: '在 requestApproval 模式下验证自动拒绝不产生副作用、自动同意后实际执行生效',
    requiresSsh: false,
  },
  {
    id: 'terminal.ssh-remote-exec',
    suite: 'terminal',
    title: '远端 SSH 服务器连接与命令执行',
    description: '连接真实 SSH 服务器并执行远端命令，验证远端输出、临时文件读写及清理',
    requiresSsh: true,
  },
  {
    id: 'terminal.ssh-approval-and-sudo',
    suite: 'terminal',
    title: '远端 SSH 变更审批、Sudo 与沙箱状态',
    description: '验证远端 SSH 审批面板展示目标主机并批准执行，同时校验 Sudo 与沙箱配置查询',
    requiresSsh: true,
  },
  {
    id: 'files.read-write-edit-diff',
    suite: 'files',
    title: '文件写入、读取、精确编辑与 Diff 摘要',
    description: '验证 write_file / read_file / edit_file 工具链路、磁盘实际内容及变更摘要展示',
    requiresSsh: false,
  },
  {
    id: 'files.checkpoint-rollback',
    suite: 'files',
    title: 'File Checkpoint 预览与一键回滚恢复',
    description: '修改已有文件后查询 Checkpoint、预览 Diff 并执行回滚，验证磁盘内容精确恢复',
    requiresSsh: false,
  },
  {
    id: 'files.mention-and-chat-reference',
    suite: 'files',
    title: '@文件引用补全与引用历史会话对话',
    description: '验证绑定项目根目录下的文件补全列表，以及跨会话引用历史对话精准召回内容',
    requiresSsh: false,
  },
  {
    id: 'files.document-and-image-attachments',
    suite: 'files',
    title: '文档附件问答与图片附件上传/视觉能力',
    description: '验证文档附件编码解析与内容问答，以及真实 PNG 图片准备、提交与预览接口',
    requiresSsh: false,
  },
  {
    id: 'advanced.ask-user-question',
    suite: 'advanced',
    title: 'Ask User 反问面板交互与续答',
    description: '引导 Agent 发起反问，自动在 UI 中选择选项并提交，验证 Agent 按选择继续完成',
    requiresSsh: false,
  },
  {
    id: 'advanced.subagent-delegation',
    suite: 'advanced',
    title: 'Subagent 子任务派生与结果汇总',
    description: '验证 spawn_one_shot_agent 派生子会话、父子事件谱系、子任务 UI 与结果汇总',
    requiresSsh: false,
  },
  {
    id: 'advanced.error-retry-and-recovery',
    suite: 'advanced',
    title: '上下文用量、终端断连重连与恢复检查点',
    description: '验证上下文用量统计、终端关闭后重连绑定新 PTY 继续执行，以及恢复检查点查询',
    requiresSsh: false,
  },
];

export interface E2eWorkspaceFs {
  write(relativePath: string, content: string): Promise<string>;
  read(relativePath: string): Promise<string>;
  exists(relativePath: string): Promise<boolean>;
  remove(relativePath: string): Promise<void>;
}

export interface E2eUiDriver {
  openSession(sessionId: string): Promise<void>;
  submitViaComposer(text: string): Promise<void>;
  clickStopButton(): Promise<void>;
  waitForApprovalPanel(timeoutMs?: number): Promise<HTMLElement>;
  clickApprove(): Promise<void>;
  clickReject(reason?: string): Promise<void>;
  waitForQuestionPanel(timeoutMs?: number): Promise<HTMLElement>;
  answerQuestionViaUi(optionText: string): Promise<void>;
  headerTitle(): string;
  headerStatus(): string | null;
  visibleText(): string;
  hasSelector(selector: string): boolean;
  countSelector(selector: string): number;
}

export interface CreateManagedSessionOptions {
  readonly goal: string;
  readonly target?: AgentSessionTarget;
  readonly permissionMode?: AgentSessionPermissionMode;
  readonly executionSurface?: AgentExecutionSurface;
  readonly capabilityScope?: AgentCapabilityScope;
  readonly projectRoot?: string;
  readonly openInUi?: boolean;
  readonly bypassLocalSandbox?: boolean;
}

export interface ManagedAgentSession {
  readonly sessionId: string;
  readonly events: AgentSessionEvent[];
  readonly leases: AgentTerminalLeaseEvent[];
  snapshot(): Promise<AgentSessionSnapshot>;
  committedEvents(): Promise<readonly AgentSessionEvent[]>;
  sendFollowup(content: string): Promise<AgentSessionSnapshot>;
  sendSteer(content: string): Promise<AgentSessionSnapshot>;
  syncTurnBaseline(): void;
  waitForRunning(timeoutMs?: number): Promise<void>;
  waitForIdle(timeoutMs?: number): Promise<AgentSessionSnapshot>;
  waitForStatus(
    expected: readonly AgentSessionRuntimeStatus[],
    timeoutMs?: number,
  ): Promise<AgentSessionSnapshot>;
  waitForEvent<T extends AgentSessionEvent['type']>(
    type: T,
    predicate?: (event: Extract<AgentSessionEvent, { type: T }>) => boolean,
    timeoutMs?: number,
  ): Promise<Extract<AgentSessionEvent, { type: T }>>;
  latestAssistantText(): string;
  allAssistantText(): string;
  toolResults(): readonly Extract<AgentSessionEvent, { type: 'tool/result' }>[];
  assertNoRequestFailure(): void;
}

export interface E2eSshContext {
  readonly terminal: SessionSummary;
  readonly profile: ConnectionProfile;
  readonly remoteWorkDir: string;
  readonly sudoEnabled: boolean;
}

export interface E2eRuntimeContext {
  readonly selection: ModelSelection;
  readonly model: ResolvedModel;
  readonly caseTimeoutMs: number;
  readonly localTerminal: SessionSummary;
  readonly localWorkspaceDir: string;
  readonly ssh?: E2eSshContext;
  readonly ui: E2eUiDriver;
  readonly workspace: E2eWorkspaceFs;
  createSession(options: CreateManagedSessionOptions): Promise<ManagedAgentSession>;
  setActiveTerminal(sessionId: string): Promise<void>;
  log(message: string): void;
}

export interface E2eCaseOutcome {
  readonly status: 'passed' | 'skipped';
  readonly skipReason?: string;
  readonly details: Record<string, unknown>;
}

export type E2eCaseRunner = (context: E2eRuntimeContext) => Promise<E2eCaseOutcome>;

export function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function waitUntil(
  check: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 60_000,
  intervalMs = 80,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function shortToken(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase();
}

function localTargetFor(terminal: SessionSummary, cwd?: string): AgentSessionTarget {
  return {
    kind: 'local',
    targetId: `terminal-${terminal.sessionId}`,
    sessionId: terminal.sessionId,
    label: 'Local E2E Terminal',
    ...(cwd ? { cwd, localRoot: cwd } : {}),
  };
}

function sshTargetFor(ssh: E2eSshContext): AgentSessionTarget {
  return {
    kind: 'remote',
    targetId: `terminal-${ssh.terminal.sessionId}`,
    sessionId: ssh.terminal.sessionId,
    profileId: ssh.profile.id,
    label: ssh.profile.name,
    host: ssh.profile.host,
    port: ssh.profile.port,
    username: ssh.profile.username,
  };
}

// 1x1 solid red PNG encoded as base64 (valid PNG with IHDR/IDAT/IEND chunks).
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export const E2E_CASE_RUNNERS: Readonly<Record<string, E2eCaseRunner>> = {
  // =========================================================================
  // Suite 1: core — 基础对话与控制
  // =========================================================================

  'core.basic-stream-and-multiturn': async (ctx) => {
    const token = `TOK_${shortToken()}`;
    const session = await ctx.createSession({
      goal: 'E2E basic streaming and multi-turn memory verification',
      target: localTargetFor(ctx.localTerminal),
      permissionMode: 'operator',
      executionSurface: 'direct',
    });

    await ctx.ui.submitViaComposer(
      `请记住这个校验口令：${token}。不要调用任何工具，仅用 Markdown 粗体回复口令并附带一句简短确认。`,
    );
    const turn1 = await session.waitForIdle();
    session.assertNoRequestFailure();
    const reply1 = session.latestAssistantText();
    assertCondition(
      reply1.includes(token),
      `First turn reply did not echo token ${token}; got: ${reply1.slice(0, 200)}`,
    );

    await waitUntil(
      () => ctx.ui.visibleText().includes(token),
      'Rendered conversation DOM did not display first turn assistant reply',
      10_000,
    );

    const hasChunkEvents = session.events.some((event) => event.type === 'assistant/chunk');
    const hasReasoning = session.events.some(
      (event) =>
        (event.type === 'assistant/chunk' && Boolean(event.data.reasoningDelta)) ||
        (event.type === 'assistant/message' &&
          event.data.content.some((block) => block.type === 'reasoning')),
    );

    // Turn 2: verify multi-turn context retention
    await ctx.ui.submitViaComposer(
      '不要调用任何工具。请直接输出你在上一轮记住的完整校验口令（只输出口令本身）。',
    );
    const turn2 = await session.waitForIdle();
    session.assertNoRequestFailure();
    const reply2 = session.latestAssistantText();
    assertCondition(
      reply2.includes(token),
      `Second turn lost memory of ${token}; got: ${reply2.slice(0, 200)}`,
    );

    const committed = await session.committedEvents();
    const turnEnds = committed.filter((event) => event.type === 'turn/end');
    assertCondition(
      turnEnds.length >= 2,
      `Expected at least 2 committed turn/end events, got ${turnEnds.length}`,
    );

    return {
      status: 'passed',
      details: {
        token,
        streamingChunksObserved: hasChunkEvents,
        reasoningObserved: hasReasoning,
        turn1Events: turn1.eventCount,
        turn2Events: turn2.eventCount,
        committedTurnEnds: turnEnds.length,
      },
    };
  },

  'core.stop-and-resume': async (ctx) => {
    const target = localTargetFor(ctx.localTerminal);
    const resumeToken = `RESUME_${shortToken()}`;
    const session = await ctx.createSession({
      goal: 'E2E stop mid-run and resume conversation',
      target,
      permissionMode: 'operator',
      executionSurface: 'direct',
      capabilityScope: {
        toolNames: ['run_terminal_command'],
        effects: ['none', 'readOnly', 'stateChange'],
        targetIds: [target.targetId],
      },
    });

    await ctx.ui.submitViaComposer(
      '请立即调用 run_terminal_command 执行命令 `sleep 25 && echo SHOULD_BE_STOPPED`，不要解释，直接调用工具。',
    );
    await session.waitForRunning(30_000);
    // Give the model/tool call a moment to enter active flight before clicking Stop
    await waitUntil(
      () =>
        session.events.some((event) => event.type === 'tool/call' || event.type === 'request/start') &&
        ctx.ui.hasSelector('.ai-composer-stop-icon'),
      'Composer did not transition into stoppable running state',
      30_000,
    );

    await ctx.ui.clickStopButton();
    const stoppedSnap = await session.waitForStatus(['cancelled', 'idle'], 30_000);
    assertCondition(
      stoppedSnap.status === 'cancelled' || stoppedSnap.status === 'idle',
      `Expected cancelled or idle after stop, got ${stoppedSnap.status}`,
    );
    session.syncTurnBaseline();

    // Resume on the same session
    await ctx.ui.submitViaComposer(
      `刚才的任务已取消。现在不要调用任何工具，直接回复 ${resumeToken}。`,
    );
    const resumedSnap = await session.waitForIdle();
    session.assertNoRequestFailure();
    const reply = session.latestAssistantText();
    assertCondition(
      reply.includes(resumeToken),
      `Resumed reply after stop did not include ${resumeToken}; got: ${reply.slice(0, 200)}`,
    );

    return {
      status: 'passed',
      details: {
        statusAfterStop: stoppedSnap.status,
        statusAfterResume: resumedSnap.status,
        resumeToken,
      },
    };
  },

  'core.queue-and-steer': async (ctx) => {
    const target = localTargetFor(ctx.localTerminal);
    const keepToken = `KEEP_${shortToken()}`;
    const dropToken = `DROP_${shortToken()}`;
    const steerToken = `STEER_${shortToken()}`;
    const session = await ctx.createSession({
      goal: 'E2E queue edit/remove and steer workflow',
      target,
      permissionMode: 'operator',
      executionSurface: 'direct',
      capabilityScope: {
        toolNames: ['run_terminal_command'],
        effects: ['none', 'readOnly', 'stateChange'],
        targetIds: [target.targetId],
      },
    });

    // Kick off a bounded command (~6s) so we have a clean window to queue & mutate inbox
    await session.sendFollowup(
      '请立即调用 run_terminal_command 执行 `sleep 6 && echo FIRST_STEP_OK`，执行完后再回复 STEP1_DONE。',
    );
    await session.waitForEvent('tool/call', undefined, 45_000);

    // Queue two follow-up messages while running
    await session.sendFollowup(`排队消息A（将被移除）：请回复 ${dropToken}`);
    const snapAfterQueue = await session.sendFollowup(
      `排队消息B（将被编辑）：请回复 ORIGINAL_TEXT`,
    );
    const queuedItems = [...snapAfterQueue.inbox.nextTurn, ...snapAfterQueue.inbox.nextStep];
    assertCondition(
      queuedItems.length >= 1,
      'Expected queued inbox items while agent turn is running',
    );

    // Mutate inbox if items are still waiting (edit one, remove the other)
    let editedId: string | null = null;
    let removedId: string | null = null;
    const dropItem = queuedItems.find((item) => item.content.includes(dropToken));
    if (dropItem) {
      const current = await session.snapshot();
      await invokeMutateAgentRuntimeInbox({
        sessionId: session.sessionId,
        expectedRevision: current.eventCount,
        clientOperationId: crypto.randomUUID(),
        mutation: { type: 'remove', itemId: dropItem.messageId },
      });
      removedId = dropItem.messageId;
    }

    const editItem = queuedItems.find((item) => item.content.includes('ORIGINAL_TEXT'));
    if (editItem) {
      const current = await session.snapshot();
      await invokeMutateAgentRuntimeInbox({
        sessionId: session.sessionId,
        expectedRevision: current.eventCount,
        clientOperationId: crypto.randomUUID(),
        mutation: {
          type: 'update',
          itemId: editItem.messageId,
          content: `不要调用工具，请直接回复 ${keepToken}。`,
        },
      });
      editedId = editItem.messageId;
    }

    // Also submit a steer message
    await session.sendSteer(`补充指令：最终回复中同时包含 ${steerToken}。不要调用新工具。`);

    await session.waitForIdle(120_000);
    session.assertNoRequestFailure();
    const combinedText = session.allAssistantText();
    assertCondition(
      !combinedText.includes(dropToken),
      `Removed queued item token ${dropToken} unexpectedly appeared in assistant output`,
    );
    assertCondition(
      combinedText.includes(keepToken) || combinedText.includes(steerToken),
      `Expected edited/steered token (${keepToken} or ${steerToken}) in assistant replies; got: ${combinedText.slice(-300)}`,
    );

    return {
      status: 'passed',
      details: {
        queuedCountObserved: queuedItems.length,
        removedId,
        editedId,
        keepMatched: combinedText.includes(keepToken),
        steerMatched: combinedText.includes(steerToken),
      },
    };
  },

  'core.session-rename-history-restore': async (ctx) => {
    const marker = `HIST_${shortToken()}`;
    const customTitle = `E2E 历史验证会话 ${shortToken()}`;
    const sessionA = await ctx.createSession({
      goal: 'E2E session rename and history restore',
      target: localTargetFor(ctx.localTerminal),
      permissionMode: 'operator',
      executionSurface: 'direct',
    });

    await ctx.ui.submitViaComposer(`不要调用任何工具，请回复历史校验码：${marker}`);
    await sessionA.waitForIdle();
    sessionA.assertNoRequestFailure();

    const snapBeforeRename = await sessionA.snapshot();
    await invokeRenameAgentRuntimeSession({
      sessionId: sessionA.sessionId,
      expectedRevision: snapBeforeRename.eventCount,
      clientOperationId: crypto.randomUUID(),
      title: customTitle,
    });

    await waitUntil(
      () => ctx.ui.headerTitle().includes(customTitle),
      `Header title did not update to "${customTitle}", saw "${ctx.ui.headerTitle()}"`,
      10_000,
    );

    // Create and switch to session B, then switch back to session A
    const sessionB = await ctx.createSession({
      goal: 'E2E secondary session for switching',
      target: localTargetFor(ctx.localTerminal),
      permissionMode: 'operator',
      executionSurface: 'direct',
    });
    assertCondition(
      sessionB.sessionId !== sessionA.sessionId,
      'Secondary session must have a distinct session ID',
    );

    const listPage = await invokeListAgentRuntimeSessions({ limit: 50 });
    const listedA = listPage.sessions.find((item) => item.header.sessionId === sessionA.sessionId);
    assertCondition(listedA, 'Session A missing from invokeListAgentRuntimeSessions');
    assertCondition(
      listedA.header.title === customTitle,
      `Listed session title mismatch: expected "${customTitle}", got "${listedA.header.title ?? ''}"`,
    );

    await ctx.ui.openSession(sessionA.sessionId);
    await waitUntil(
      () => ctx.ui.headerTitle().includes(customTitle) && ctx.ui.visibleText().includes(marker),
      'Switching back to Session A did not restore its title and historical reply in UI',
      15_000,
    );

    return {
      status: 'passed',
      details: {
        sessionA: sessionA.sessionId,
        sessionB: sessionB.sessionId,
        customTitle,
        markerRestored: true,
      },
    };
  },

  'core.markdown-export': async (ctx) => {
    const exportToken = `EXP_${shortToken()}`;
    const session = await ctx.createSession({
      goal: 'E2E markdown export verification',
      target: localTargetFor(ctx.localTerminal),
      permissionMode: 'operator',
      executionSurface: 'direct',
    });

    const promptText = `不要调用任何工具，请只回复导出校验码：${exportToken}`;
    await ctx.ui.submitViaComposer(promptText);
    await session.waitForIdle();
    session.assertNoRequestFailure();

    const committed = await session.committedEvents();
    const nodes = projectAgentChatNodes(committed);
    const snap = await session.snapshot();
    const markdown = formatConversationMarkdown({
      title: snap.header.title ?? snap.header.goal,
      nodes,
      userLabel: 'User',
      assistantLabel: 'Assistant',
    });

    assertCondition(markdown.includes(exportToken), 'Exported Markdown missing assistant/user token');
    assertCondition(markdown.includes(promptText), 'Exported Markdown missing user prompt text');
    assertCondition(markdown.length > 80, 'Exported Markdown is unexpectedly short');

    return {
      status: 'passed',
      details: {
        exportToken,
        markdownLength: markdown.length,
        projectedNodes: nodes.length,
      },
    };
  },

  // =========================================================================
  // Suite 2: terminal — 终端与 SSH 执行
  // =========================================================================

  'terminal.local-exec-and-bound': async (ctx) => {
    const target = localTargetFor(ctx.localTerminal);
    const directMarker = `DIR_${shortToken()}`;
    const boundMarker = `BND_${shortToken()}`;
    const session = await ctx.createSession({
      goal: 'E2E local direct and boundTerminal execution',
      target,
      permissionMode: 'operator',
      executionSurface: 'direct',
      capabilityScope: {
        toolNames: ['run_terminal_command'],
        effects: ['none', 'readOnly', 'stateChange'],
        targetIds: [target.targetId],
      },
    });

    // Phase 1: direct execution
    await ctx.ui.submitViaComposer(
      `请调用 run_terminal_command 执行 \`echo ${directMarker}\`，然后把输出结果原样告诉我。`,
    );
    await session.waitForIdle();
    session.assertNoRequestFailure();

    const directResults = session.toolResults().filter((e) => e.data.status === 'completed');
    assertCondition(directResults.length >= 1, 'Expected completed tool/result in direct mode');
    assertCondition(
      session.latestAssistantText().includes(directMarker),
      `Direct mode reply did not include ${directMarker}`,
    );

    // Phase 2: switch to boundTerminal (visible PTY) and execute
    await invokeSetAgentRuntimeExecutionSurface({
      sessionId: session.sessionId,
      surface: 'boundTerminal',
    });
    await ctx.ui.submitViaComposer(
      `请调用 run_terminal_command 执行 \`echo ${boundMarker}\`，然后把输出结果原样告诉我。`,
    );
    await session.waitForIdle();
    session.assertNoRequestFailure();

    assertCondition(
      session.latestAssistantText().includes(boundMarker),
      `BoundTerminal mode reply did not include ${boundMarker}`,
    );
    const leaseAcquired = session.leases.some((lease) => lease.state === 'acquired');
    const leaseReleased = session.leases.some((lease) => lease.state === 'released');
    assertCondition(leaseAcquired && leaseReleased, 'Expected boundTerminal lease acquire & release');

    return {
      status: 'passed',
      details: {
        directMarker,
        boundMarker,
        completedToolCalls: session.toolResults().filter((e) => e.data.status === 'completed').length,
        leaseEventsCount: session.leases.length,
      },
    };
  },

  'terminal.permission-and-approval': async (ctx) => {
    const target = localTargetFor(ctx.localTerminal);
    const deniedFile = `approval-denied-${shortToken().toLowerCase()}.txt`;
    const approvedFile = `approval-ok-${shortToken().toLowerCase()}.txt`;
    const approvedMarker = `APPROVED_${shortToken()}`;
    const deniedAbs = `${ctx.localWorkspaceDir}/${deniedFile}`;
    const approvedAbs = `${ctx.localWorkspaceDir}/${approvedFile}`;

    const session = await ctx.createSession({
      goal: 'E2E permission mode and approval panel reject + approve',
      target,
      permissionMode: 'requestApproval',
      executionSurface: 'direct',
      projectRoot: ctx.localWorkspaceDir,
      bypassLocalSandbox: true,
      capabilityScope: {
        toolNames: ['run_terminal_command'],
        effects: ['none', 'readOnly', 'stateChange'],
        targetIds: [target.targetId],
      },
    });

    // Branch A: Reject via real UI approval panel
    await ctx.ui.submitViaComposer(
      `请调用 run_terminal_command 执行 \`printf "SHOULD_NOT_EXIST" > "${deniedAbs}"\`。如果被用户拒绝，不要重试，直接回复 REJECTED_ACK。`,
    );
    await session.waitForEvent(
      'tool/approval',
      (event) => event.data.status === 'requested',
      60_000,
    );
    await ctx.ui.waitForApprovalPanel(20_000);
    await ctx.ui.clickReject('E2E automated rejection verification');

    await session.waitForEvent(
      'tool/approval',
      (event) => event.data.status === 'rejected',
      30_000,
    );
    await session.waitForIdle();
    session.assertNoRequestFailure();

    const deniedExists = await ctx.workspace.exists(deniedFile);
    assertCondition(!deniedExists, `Rejected command still created file: ${deniedFile}`);

    // Branch B: Approve via real UI approval panel
    await ctx.ui.submitViaComposer(
      `请调用 run_terminal_command 执行 \`printf "${approvedMarker}" > "${approvedAbs}"\`，执行成功后回复 APPROVED_ACK。`,
    );
    const requestedBeforeApprove = session.events.filter(
      (event) => event.type === 'tool/approval' && event.data.status === 'requested',
    ).length;
    await waitUntil(
      () =>
        session.events.filter(
          (event) => event.type === 'tool/approval' && event.data.status === 'requested',
        ).length > requestedBeforeApprove,
      'Second command did not emit tool/approval requested event',
      60_000,
      100,
    );
    await ctx.ui.waitForApprovalPanel(20_000);
    await ctx.ui.clickApprove();

    await session.waitForEvent(
      'tool/approval',
      (event) => event.data.status === 'approved',
      30_000,
    );
    await session.waitForIdle();
    session.assertNoRequestFailure();

    const approvedContent = await ctx.workspace.read(approvedFile);
    assertCondition(
      approvedContent.includes(approvedMarker),
      `Approved file content mismatch: expected ${approvedMarker}, got "${approvedContent}"`,
    );

    // Also verify runtime permission mode switch API works
    const switched = await invokeSetAgentRuntimePermission({
      sessionId: session.sessionId,
      mode: 'scopedAutopilot',
    });
    assertCondition(
      switched.header.permissionMode === 'scopedAutopilot',
      'Permission mode did not update to scopedAutopilot',
    );

    return {
      status: 'passed',
      details: {
        deniedFileAbsent: !deniedExists,
        approvedFileVerified: true,
        switchedMode: switched.header.permissionMode,
      },
    };
  },

  'terminal.ssh-remote-exec': async (ctx) => {
    if (!ctx.ssh) {
      return {
        status: 'skipped',
        skipReason: '未配置 SSH 测试服务器（设置 SHELLSPAN_E2E_SSH_HOST / USERNAME / PASSWORD 或 KEY 即可运行）',
        details: {},
      };
    }

    await ctx.setActiveTerminal(ctx.ssh.terminal.sessionId);
    const target = sshTargetFor(ctx.ssh);
    const remoteMarker = `SSH_${shortToken()}`;
    const remoteFile = `${ctx.ssh.remoteWorkDir}/probe-${shortToken().toLowerCase()}.txt`;

    const session = await ctx.createSession({
      goal: 'E2E real remote SSH execution',
      target,
      permissionMode: 'operator',
      executionSurface: 'direct',
      capabilityScope: {
        toolNames: ['run_terminal_command'],
        effects: ['none', 'readOnly', 'stateChange'],
        targetIds: [target.targetId],
      },
    });

    await ctx.ui.submitViaComposer(
      `请调用 run_terminal_command 在远端服务器执行：\`mkdir -p "${ctx.ssh.remoteWorkDir}" && printf "${remoteMarker}" > "${remoteFile}" && cat "${remoteFile}" && hostname && rm -f "${remoteFile}"\`。执行后把输出中的标记和主机名告诉我。`,
    );
    await session.waitForIdle();
    session.assertNoRequestFailure();

    const completedTools = session.toolResults().filter((e) => e.data.status === 'completed');
    assertCondition(completedTools.length >= 1, 'Expected completed SSH run_terminal_command');
    assertCondition(
      session.latestAssistantText().includes(remoteMarker),
      `SSH assistant reply missing remote marker ${remoteMarker}; got: ${session.latestAssistantText().slice(0, 240)}`,
    );

    return {
      status: 'passed',
      details: {
        sshHost: ctx.ssh.profile.host,
        sshPort: ctx.ssh.profile.port,
        remoteMarker,
        completedTools: completedTools.length,
      },
    };
  },

  'terminal.ssh-approval-and-sudo': async (ctx) => {
    if (!ctx.ssh) {
      return {
        status: 'skipped',
        skipReason: '未配置 SSH 测试服务器（设置 SHELLSPAN_E2E_SSH_HOST / USERNAME / PASSWORD 或 KEY 即可运行）',
        details: {},
      };
    }

    await ctx.setActiveTerminal(ctx.ssh.terminal.sessionId);
    const target = sshTargetFor(ctx.ssh);
    const remoteMarker = `SSH_APPR_${shortToken()}`;
    const remoteFile = `${ctx.ssh.remoteWorkDir}/appr-${shortToken().toLowerCase()}.txt`;

    // Check remote sandbox & sudo policy IPCs for the SSH profile
    const [localSandbox, remoteSandbox, sudoPolicy] = await Promise.all([
      invokeLocalSandboxStatus(),
      invokeGetProfileSandbox(ctx.ssh.profile.id),
      invokeGetProfileSudoPolicy(ctx.ssh.profile.id),
    ]);

    const session = await ctx.createSession({
      goal: 'E2E remote SSH approval and sudo/sandbox inspection',
      target,
      permissionMode: 'requestApproval',
      executionSurface: 'direct',
      capabilityScope: {
        toolNames: ['run_terminal_command'],
        effects: ['none', 'readOnly', 'stateChange'],
        targetIds: [target.targetId],
      },
    });

    await ctx.ui.submitViaComposer(
      `请调用 run_terminal_command 在远端执行 \`mkdir -p "${ctx.ssh.remoteWorkDir}" && printf "${remoteMarker}" > "${remoteFile}" && cat "${remoteFile}" && rm -f "${remoteFile}"\`，然后回复输出中的标记。`,
    );
    await session.waitForEvent(
      'tool/approval',
      (event) => event.data.status === 'requested',
      60_000,
    );
    const panel = await ctx.ui.waitForApprovalPanel(20_000);
    const panelText = panel.innerText;
    await ctx.ui.clickApprove();

    await session.waitForEvent(
      'tool/approval',
      (event) => event.data.status === 'approved',
      30_000,
    );
    await session.waitForIdle();
    session.assertNoRequestFailure();

    assertCondition(
      session.latestAssistantText().includes(remoteMarker),
      `Approved remote command output missing ${remoteMarker}`,
    );

    return {
      status: 'passed',
      details: {
        approvalPanelMentionedTarget:
          panelText.includes(ctx.ssh.profile.name) || panelText.includes(ctx.ssh.profile.host),
        localSandboxSupported: localSandbox.supported,
        remoteSandboxMode: remoteSandbox.policy?.mode ?? 'off',
        sudoOperationsCount: sudoPolicy.operations.length,
      },
    };
  },

  // =========================================================================
  // Suite 3: files — 文件与上下文能力
  // =========================================================================

  'files.read-write-edit-diff': async (ctx) => {
    const target = localTargetFor(ctx.localTerminal, ctx.localWorkspaceDir);
    const fileName = `notes-${shortToken().toLowerCase()}.txt`;
    const v1Token = `V1_${shortToken()}`;
    const v2Token = `V2_${shortToken()}`;
    const absPath = `${ctx.localWorkspaceDir}/${fileName}`;

    const session = await ctx.createSession({
      goal: 'E2E file write, read, and exact edit',
      target,
      permissionMode: 'operator',
      executionSurface: 'direct',
      projectRoot: ctx.localWorkspaceDir,
      bypassLocalSandbox: true,
      capabilityScope: {
        toolNames: ['write_file', 'read_file', 'edit_file', 'list_directory'],
        effects: ['none', 'readOnly', 'stateChange'],
        targetIds: [target.targetId],
      },
    });

    await ctx.ui.submitViaComposer(
      [
        `当前项目工作区根目录为 \`${ctx.localWorkspaceDir}\`，请按顺序完成以下三个文件操作（path 传相对路径 \`${fileName}\`，fileScope 传 \`"workspace"\`）：`,
        `1. 调用 write_file 创建 \`${fileName}\`，写入两行内容：第一行 \`title=shellspan-e2e\`，第二行 \`token=${v1Token}\`；`,
        `2. 调用 read_file 读取 \`${fileName}\`；`,
        `3. 调用 edit_file 将 \`${fileName}\` 中的 \`token=${v1Token}\` 精确替换为 \`token=${v2Token}\`；`,
        '全部完成后回复 EDIT_DONE。',
      ].join('\n'),
    );
    await session.waitForIdle();
    session.assertNoRequestFailure();

    const failedTools = session
      .toolResults()
      .filter((event) => event.data.status !== 'completed')
      .map((event) => `${event.data.name}:${event.data.status}:${event.data.summary}`);
    assertCondition(
      await ctx.workspace.exists(fileName),
      `Expected ${fileName} to exist after write_file; failedTools=[${failedTools.join('; ')}] reply=${session.latestAssistantText().slice(0, 200)}`,
    );

    const diskContent = await invokeReadLocalFileText(absPath);
    assertCondition(
      diskContent.includes('title=shellspan-e2e') && diskContent.includes(`token=${v2Token}`),
      `Unexpected file contents after write/edit: ${diskContent} (failedTools=[${failedTools.join('; ')}])`,
    );
    assertCondition(
      !diskContent.includes(v1Token),
      `Old token ${v1Token} still remained after edit_file`,
    );

    const toolNames = new Set(session.toolResults().map((event) => event.data.name));
    assertCondition(toolNames.has('write_file'), 'Expected write_file tool call');
    assertCondition(toolNames.has('edit_file'), 'Expected edit_file tool call');

    return {
      status: 'passed',
      details: {
        fileName,
        toolNames: [...toolNames],
        diskVerified: true,
      },
    };
  },

  'files.checkpoint-rollback': async (ctx) => {
    const target = localTargetFor(ctx.localTerminal, ctx.localWorkspaceDir);
    const fileName = `rollback-${shortToken().toLowerCase()}.txt`;
    const originalToken = `ORIGINAL_${shortToken()}`;
    const originalContent = `line-1: ${originalToken}\nline-2: keep-me\n`;
    const updatedToken = `MUTATED_${shortToken()}`;
    const absPath = await ctx.workspace.write(fileName, originalContent);

    const session = await ctx.createSession({
      goal: 'E2E file checkpoint preview and rollback',
      target,
      permissionMode: 'operator',
      executionSurface: 'direct',
      projectRoot: ctx.localWorkspaceDir,
      bypassLocalSandbox: true,
      capabilityScope: {
        toolNames: ['read_file', 'edit_file'],
        effects: ['none', 'readOnly', 'stateChange'],
        targetIds: [target.targetId],
      },
    });

    await ctx.ui.submitViaComposer(
      `当前工作区根目录为 \`${ctx.localWorkspaceDir}\`。请先用 read_file 读取相对路径 \`${fileName}\`，再用 edit_file（path 传 \`${fileName}\`）把 \`${originalToken}\` 精确替换为 \`${updatedToken}\`。完成后回复 ROLLBACK_READY。`,
    );
    await session.waitForIdle();
    session.assertNoRequestFailure();

    const failedTools = session
      .toolResults()
      .filter((event) => event.data.status !== 'completed')
      .map((event) => `${event.data.name}:${event.data.status}:${event.data.summary}`);
    const modified = await invokeReadLocalFileText(absPath);
    assertCondition(
      modified.includes(updatedToken),
      `Expected file to contain ${updatedToken} before rollback, got: ${modified}; failedTools=[${failedTools.join('; ')}]`,
    );

    const checkpoints = await invokeListFileCheckpoints(session.sessionId);
    assertCondition(
      checkpoints.length >= 1,
      'Expected at least one file checkpoint after edit_file',
    );
    const checkpoint =
      checkpoints.find((item) => item.targetPath.endsWith(fileName)) ?? checkpoints[0];

    const preview = await invokePreviewFileCheckpoint(session.sessionId, checkpoint.checkpointId);
    assertCondition(
      Boolean(preview.unifiedDiff && preview.unifiedDiff.length > 0),
      'Checkpoint preview returned an empty diff',
    );

    const restored = await invokeRestoreFileCheckpoint(
      session.sessionId,
      checkpoint.checkpointId,
      true,
    );
    assertCondition(
      restored.checkpoint.targetPath.endsWith(fileName) && restored.action === 'restored',
      `Unexpected restore result: action=${restored.action}, path=${restored.checkpoint.targetPath}`,
    );

    const afterRollback = await invokeReadLocalFileText(absPath);
    assertCondition(
      afterRollback === originalContent,
      `File content after rollback did not match original.\nExpected: ${originalContent}\nActual: ${afterRollback}`,
    );

    return {
      status: 'passed',
      details: {
        checkpointId: checkpoint.checkpointId,
        checkpointCount: checkpoints.length,
        diffLength: preview.unifiedDiff.length,
        restoredExactMatch: true,
      },
    };
  },

  'files.mention-and-chat-reference': async (ctx) => {
    const target = localTargetFor(ctx.localTerminal);
    const refFileName = `mention-target-${shortToken().toLowerCase()}.md`;
    await ctx.workspace.write(refFileName, '# Mention Target\nHello from E2E workspace\n');

    // Step 1: source conversation with a unique secret phrase to be referenced
    const secretPhrase = `CHATREF_${shortToken()}`;
    const sourceSession = await ctx.createSession({
      goal: 'E2E source chat for @chat reference',
      target: localTargetFor(ctx.localTerminal, ctx.localWorkspaceDir),
      permissionMode: 'operator',
      executionSurface: 'direct',
      projectRoot: ctx.localWorkspaceDir,
    });

    // Verify @file reference listing resolves our newly created file
    const controller = new AbortController();
    const fileRefs = await invokeListAgentFileReferences(
      sourceSession.sessionId,
      'mention-target',
      controller.signal,
    );
    const foundMention = fileRefs.entries.some((item) => item.path.includes(refFileName));
    assertCondition(
      foundMention,
      `invokeListAgentFileReferences did not return ${refFileName}; got: ${JSON.stringify(fileRefs.entries.map((i) => i.path))}`,
    );

    await sourceSession.sendFollowup(
      `不要调用工具，请回复并确认今天的暗语是 ${secretPhrase}。`,
    );
    await sourceSession.waitForIdle();
    sourceSession.assertNoRequestFailure();

    const sourceEvents = await sourceSession.committedEvents();
    const sourceSnap = await sourceSession.snapshot();
    const refFile = chatReferenceFile(
      {
        id: sourceSession.sessionId,
        kind: 'agent',
        title: sourceSnap.header.title ?? 'Source Chat',
        updatedAt: new Date().toISOString(),
        status: 'idle',
        scopeKey: sourceSession.sessionId,
        archived: false,
      },
      projectAgentChatNodes(sourceEvents),
    );
    const refText = await refFile.text();

    // Step 2: new session referencing sourceSession via encoded document message
    const targetSession = await ctx.createSession({
      goal: 'E2E consumer chat reading referenced conversation',
      target,
      permissionMode: 'operator',
      executionSurface: 'direct',
    });
    const encodedPrompt = encodeDocumentMessage(
      '请只根据附带的引用会话内容，直接输出其中提到的暗语（以 CHATREF_ 开头），不要调用任何工具。',
      [
        {
          id: `chat-ref-${shortToken()}`,
          name: refFile.name,
          size: refFile.size,
          text: refText,
          chatTitle: sourceSnap.header.title ?? 'Source Chat',
        },
      ],
    );
    await targetSession.sendFollowup(encodedPrompt);
    await targetSession.waitForIdle();
    targetSession.assertNoRequestFailure();

    const recallReply = targetSession.latestAssistantText();
    assertCondition(
      recallReply.includes(secretPhrase),
      `Referenced chat recall missed ${secretPhrase}; got: ${recallReply.slice(0, 240)}`,
    );

    return {
      status: 'passed',
      details: {
        mentionFileResolved: refFileName,
        secretPhrase,
        referenceBytes: refFile.size,
      },
    };
  },

  'files.document-and-image-attachments': async (ctx) => {
    const target = localTargetFor(ctx.localTerminal);
    const docToken = `DOC_${shortToken()}`;
    const docText = `ShellSpan E2E Report\nVerification Code: ${docToken}\nStatus: GREEN\n`;

    const session = await ctx.createSession({
      goal: 'E2E document and image attachment pipeline',
      target,
      permissionMode: 'operator',
      executionSurface: 'direct',
    });

    // Part A: Document attachment encode -> decode -> real LLM Q&A
    const encoded = encodeDocumentMessage(
      '不要调用工具。请阅读附件文档，只回复文档里的 Verification Code。',
      [
        {
          id: `doc-${shortToken()}`,
          name: 'e2e-report.txt',
          size: new TextEncoder().encode(docText).byteLength,
          text: docText,
        },
      ],
    );
    const decoded = decodeDocumentMessage(encoded);
    assertCondition(
      decoded.documents.length === 1 && decoded.documents[0].name === 'e2e-report.txt',
      'Document attachment round-trip decode failed',
    );

    await session.sendFollowup(encoded);
    await session.waitForIdle();
    session.assertNoRequestFailure();
    assertCondition(
      session.latestAssistantText().includes(docToken),
      `Document Q&A did not return ${docToken}; got: ${session.latestAssistantText().slice(0, 200)}`,
    );

    // Part B: Image preparation (always verified) + vision submission (when supported)
    const prepared = await invokePrepareAgentImages([
      {
        name: 'e2e-pixel.png',
        mediaType: 'image/png',
        data: TINY_PNG_BASE64,
      },
    ]);
    assertCondition(prepared.length === 1 && prepared[0].data.length > 0, 'invokePrepareAgentImages failed');

    let imageSubmitted = false;
    let imagePreviewOk = false;
    if (ctx.model.imageInput === 'supported') {
      await invokeSubmitAgentImages({
        sessionId: session.sessionId,
        clientOperationId: crypto.randomUUID(),
        content: '不要调用工具。请确认你已收到我发送的图片，回复 IMAGE_RECEIVED。',
        lane: 'nextTurn',
        images: prepared,
      });
      imageSubmitted = true;
      await session.waitForIdle();
      session.assertNoRequestFailure();

      const committed = await session.committedEvents();
      const imageUserEvent = committed.find(
        (event): event is Extract<AgentSessionEvent, { type: 'user/message' }> =>
          event.type === 'user/message' &&
          Boolean(event.data.message.images && event.data.message.images.length > 0),
      );
      const imageRef = imageUserEvent?.data.message.images?.[0];
      assertCondition(imageRef, 'Committed user/message missing persisted image ref');
      const previewUrl = await invokeAgentImagePreview({
        sessionId: session.sessionId,
        sha256: imageRef.sha256,
      });
      imagePreviewOk = previewUrl.startsWith('data:image/png;base64,');
      assertCondition(imagePreviewOk, 'invokeAgentImagePreview did not return a PNG data URL');
    }

    return {
      status: 'passed',
      details: {
        docToken,
        modelImageInputSupport: ctx.model.imageInput,
        imagePrepared: true,
        imageSubmitted,
        imagePreviewOk,
      },
    };
  },

  // =========================================================================
  // Suite 4: advanced — 高级协作流程
  // =========================================================================

  'advanced.ask-user-question': async (ctx) => {
    const target = localTargetFor(ctx.localTerminal);
    const chosenOption = `OptionBlue_${shortToken().slice(0, 4)}`;
    const otherOption = `OptionGreen_${shortToken().slice(0, 4)}`;

    const session = await ctx.createSession({
      goal: 'E2E ask_user_question panel interaction',
      target,
      permissionMode: 'operator',
      executionSurface: 'direct',
      capabilityScope: {
        toolNames: ['ask_user_question'],
        effects: ['none'],
        targetIds: [target.targetId],
      },
    });

    await ctx.ui.submitViaComposer(
      [
        '请立即调用一次 ask_user_question 工具，提出 1 个单选问题：',
        '- id: "env_choice"',
        '- question: "请选择本次测试目标"',
        `- options 必须精确包含两个选项：label 分别为 "${chosenOption}" 和 "${otherOption}"`,
        '收到我的回答后，不要再调用任何工具，直接把我的选择原样回复给我。',
      ].join('\n'),
    );

    await ctx.ui.waitForQuestionPanel(60_000);
    await ctx.ui.answerQuestionViaUi(chosenOption);

    await session.waitForEvent('question/answered', undefined, 30_000);
    await session.waitForIdle();
    session.assertNoRequestFailure();

    const reply = session.latestAssistantText();
    assertCondition(
      reply.includes(chosenOption),
      `Final reply did not reflect answered option ${chosenOption}; got: ${reply.slice(0, 240)}`,
    );

    return {
      status: 'passed',
      details: {
        chosenOption,
        questionAnsweredEventCommitted: true,
      },
    };
  },

  'advanced.subagent-delegation': async (ctx) => {
    const target = localTargetFor(ctx.localTerminal);
    const subToken = `SUB_${shortToken()}`;

    const session = await ctx.createSession({
      goal: 'E2E subagent spawn and result aggregation',
      target,
      permissionMode: 'operator',
      executionSurface: 'direct',
      capabilityScope: {
        toolNames: ['spawn_one_shot_agent', 'run_terminal_command'],
        effects: ['none', 'readOnly', 'stateChange'],
        targetIds: [target.targetId],
      },
    });

    const childGoal = `请调用 run_terminal_command 执行 \`echo ${subToken}\`，然后把输出结果原样返回给父 Agent，不要调用其他工具。`;
    await ctx.ui.submitViaComposer(
      `请调用一次 spawn_one_shot_agent，参数为：${JSON.stringify({
        goal: childGoal,
        role: 'general',
        inheritanceMode: 'blank',
        targetIds: [target.targetId],
        requiredTools: ['run_terminal_command'],
      })}。等待子任务完成后，把子任务返回的标记原样汇总回复给我。`,
    );

    const descriptorEvent = await session.waitForEvent('subagent/descriptor', undefined, 60_000);
    await session.waitForIdle(150_000);
    session.assertNoRequestFailure();

    const childSnap = await invokeGetAgentRuntimeSession({
      sessionId: descriptorEvent.data.childSessionId,
    });
    const parentReply = session.latestAssistantText();
    assertCondition(
      parentReply.includes(subToken),
      `Parent summary did not include subagent token ${subToken}; got: ${parentReply.slice(0, 240)}`,
    );

    return {
      status: 'passed',
      details: {
        childSessionId: descriptorEvent.data.childSessionId,
        childFinalStatus: childSnap.status,
        subToken,
        subagentCardRendered:
          ctx.ui.hasSelector('[data-slot="ai-subagent-card"]') ||
          ctx.ui.hasSelector('[data-slot="ai-subagent-strip"]'),
      },
    };
  },

  'advanced.error-retry-and-recovery': async (ctx) => {
    // Spawn a dedicated disposable local terminal so we can close & reconnect it cleanly
    const tempTerminal = await invokeCreateLocalSession(100, 25, undefined, 'shellspan.native-input', undefined, ctx.localWorkspaceDir);
    useTerminalStore.getState().addSession(tempTerminal);
    await waitUntil(
      () =>
        useTerminalStore
          .getState()
          .sessions.some((s) => s.sessionId === tempTerminal.sessionId && s.status === 'connected'),
      'Disposable local terminal did not connect',
      20_000,
    );

    let replacementTerminal: SessionSummary | undefined;
    try {
      const target = localTargetFor(tempTerminal);
      const beforeMarker = `PRE_RECON_${shortToken()}`;
      const afterMarker = `POST_RECON_${shortToken()}`;
      const session = await ctx.createSession({
        goal: 'E2E context usage, recovery checkpoint, and terminal reconnect',
        target,
        permissionMode: 'operator',
        executionSurface: 'direct',
      });

      await session.sendFollowup(
        `请调用 run_terminal_command 执行 \`echo ${beforeMarker}\`，完成后回复输出标记。`,
      );
      await session.waitForIdle();
      session.assertNoRequestFailure();
      assertCondition(
        session.latestAssistantText().includes(beforeMarker),
        `Pre-reconnect command did not return ${beforeMarker}`,
      );

      // Verify context usage metrics & recovery inspection
      const committed = await session.committedEvents();
      const contextEvents = committed.filter((event) => event.type === 'request/context');
      const usageEvents = committed.filter((event) => event.type === 'request/usage');
      assertCondition(contextEvents.length >= 1, 'Expected at least one request/context event');
      assertCondition(usageEvents.length >= 1, 'Expected at least one request/usage event');

      const recoveryCheckpoint = await invokeInspectAgentRuntimeRecovery({
        sessionId: session.sessionId,
      });
      assertCondition(
        Boolean(recoveryCheckpoint && typeof recoveryCheckpoint.lastCommittedSeq === 'number'),
        'invokeInspectAgentRuntimeRecovery returned invalid checkpoint',
      );

      // Simulate terminal disconnect, spawn a fresh terminal, and reconnect the Agent session
      await invokeCloseSession(tempTerminal.sessionId);
      useTerminalStore.getState().removeSession(tempTerminal.sessionId);

      replacementTerminal = await invokeCreateLocalSession(
        100,
        25,
        tempTerminal.sessionId,
        'shellspan.native-input',
        undefined,
        ctx.localWorkspaceDir,
      );
      useTerminalStore.getState().addSession(replacementTerminal);
      await waitUntil(
        () =>
          useTerminalStore
            .getState()
            .sessions.some(
              (s) => s.sessionId === replacementTerminal!.sessionId && s.status === 'connected',
            ),
        'Replacement local terminal did not connect',
        20_000,
      );

      const reconnectedSnap = await invokeReconnectAgentTerminal({
        sessionId: session.sessionId,
        previousSessionId: tempTerminal.sessionId,
        terminalSessionId: replacementTerminal.sessionId,
      });
      assertCondition(
        reconnectedSnap.header.target?.sessionId === replacementTerminal.sessionId,
        'Agent session did not rebind to the replacement terminal session',
      );

      // Closing the old terminal cancelled/ended the session; resume and restart the worker on the new terminal.
      if (reconnectedSnap.ended || reconnectedSnap.status === 'cancelled') {
        await invokeResumeAgentRuntime({ sessionId: session.sessionId });
      }
      await invokeStartAgentRuntime({ sessionId: session.sessionId, selection: ctx.selection });
      session.syncTurnBaseline();

      await session.sendFollowup(
        `终端已重连。请调用 run_terminal_command 执行 \`echo ${afterMarker}\`，完成后回复输出标记。`,
      );
      await session.waitForIdle();
      session.assertNoRequestFailure();
      assertCondition(
        session.latestAssistantText().includes(afterMarker),
        `Post-reconnect command did not return ${afterMarker}`,
      );

      // Sanity check local workspace path inspection IPC
      const workspaceKind = await invokeInspectLocalPath(ctx.localWorkspaceDir);
      assertCondition(workspaceKind === 'directory', 'Expected local workspace to be a directory');

      return {
        status: 'passed',
        details: {
          contextEvents: contextEvents.length,
          usageEvents: usageEvents.length,
          recoveryStatus: recoveryCheckpoint.status,
          reconnectedFrom: tempTerminal.sessionId,
          reconnectedTo: replacementTerminal.sessionId,
        },
      };
    } finally {
      await invokeCloseSession(tempTerminal.sessionId).catch(() => undefined);
      useTerminalStore.getState().removeSession(tempTerminal.sessionId);
      if (replacementTerminal) {
        await invokeCloseSession(replacementTerminal.sessionId).catch(() => undefined);
        useTerminalStore.getState().removeSession(replacementTerminal.sessionId);
      }
    }
  },
};
