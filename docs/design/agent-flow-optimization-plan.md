# ShellSpan Agent 处理流程优化实施文档

> 目标：在完整保留 ShellSpan 既有安全纵深（Event v5 持久化、崩溃/不确定执行恢复、本地与远程沙箱、`shellspan-sudo-v1` 受控提权、终端 Lease 与脱敏边界）的前提下，分阶段解决当前 Agent 处理流程中**缓存击穿与每步冗余开销、审批疲劳与缺少 Plan Mode、MCP 冷启动与盲调、项目/主机上下文缺失、多机 Fleet 串行瓶颈、以及终端内轻量 AI 协同不足**六大核心短板。

---

## 1. 背景与现状诊断

经过对 `src-tauri/src/agent_runtime/`、`src-tauri/src/llm/`、`protocol/agent/runtime/` 与 `src/components/ai/` 全链路代码审查，并对照 Warp（Agent Mode / Oz）、Claude Code、OpenAI Codex CLI、Cursor 等竞品，现状呈现明显的“强安全、弱流畅度/效率”特征：

| 维度 | 现状（代码依据） | 核心问题 |
| :--- | :--- | :--- |
| **Prompt Cache 与每步开销** | [anthropic/mod.rs](../../src-tauri/src/llm/adapters/anthropic/mod.rs)、[step.rs](../../src-tauri/src/agent_runtime/driver/step.rs)、[driver.rs](../../src-tauri/src/agent_runtime/driver.rs)、[skill_runtime.rs](../../src-tauri/src/agent_runtime/skill_runtime.rs)、[tool_pipeline.rs](../../src-tauri/src/agent_runtime/tool_pipeline.rs) | 1）子代理每步临时提醒/每 5 步计划提醒落在 Anthropic 第 3 缓存断点，击穿历史前缀缓存；<br/>2）OpenAI Responses 未传 `prompt_cache_key`；<br/>3）`pre_step` 与 `assemble_fresh_step_request` 每步重复组装；`skill_runtime.prepare_step` 每步扫磁盘/SFTP；并行工具双 `prepare_native`；<br/>4）85% 压力下 [tool_output.rs](../../src-tauri/src/agent_runtime/tool_output.rs) 原地改写历史工具输出，未换代即破坏前缀。 |
| **现存功能断层与统计缺陷** | [compaction.rs](../../src-tauri/src/agent_runtime/compaction.rs)、[chat_completions/mod.rs](../../src-tauri/src/llm/adapters/chat_completions/mod.rs)、[ollama/mod.rs](../../src-tauri/src/llm/adapters/ollama/mod.rs)、[ai-queue-edit-composer.tsx](../../src/components/ai/workspace/ai-queue-edit-composer.tsx)、[ai-composer-seat.tsx](../../src/components/ai/workspace/ai-composer-seat.tsx) | 1）`TurnEnd` 语义压缩失败时不回退到提取式检查点（仅 `StepEnd` 回退）；<br/>2）ChatCompletions/Ollama 触达 `Length` 时返回错误并丢失 `usage`；<br/>3）已写好的队列原地编辑组件 `AiQueueEditComposer` 未挂载，编辑会删队项并覆写草稿；<br/>4）[turn-and-task-plan.md](../../protocol/agent/runtime/turn-and-task-plan.md) 工具计数漂移。 |
| **审批摩擦与规划模式** | [tool_pipeline.rs](../../src-tauri/src/agent_runtime/tool_pipeline.rs)、[auto_review.rs](../../src-tauri/src/agent_runtime/native/auto_review.rs)、[ai-approval-panel.tsx](../../src/components/ai/workspace/ai-approval-panel.tsx)、[agentPermissionStore.ts](../../src/stores/agentPermissionStore.ts) | 1）`DEFAULT_NATIVE_APPROVAL_TTL_MS = 60_000` 过短；<br/>2）无会话级命令前缀/工具白名单、审批卡无快捷键；本地自动放行仅 6 个 Unix 裸命令（Windows 为 0）；<br/>3）缺少一等公民只读 `Plan` 模式，且 `AiTaskStrip` 不展示 `step.detail`。 |
| **MCP 与上下文生态** | [mcp.rs](../../src-tauri/src/agent_runtime/native/mcp.rs)、[prompt.rs](../../src-tauri/src/agent_runtime/prompt.rs) | 1）MCP 仅本地 `stdio`，每次调用重新冷启动+强杀（15s 硬超时），且模型看不到已发现工具列表；<br/>2）不读取 `AGENTS.md` / `.shellspan/rules`，也无绑定主机 Profile 的运维记忆。 |
| **编排并发与工具效率** | [subagent.rs](../../src-tauri/src/agent_runtime/subagent.rs)、[catalog.rs](../../src-tauri/src/llm/catalog.rs)、[model_tools.rs](../../src-tauri/src/agent_runtime/model_tools.rs) | 1）Fleet `run_fleet` 波次实际逐台串行；子代理与压缩无法路由轻量模型；无备用路由 Fallback；<br/>2）`search_text` 无正则、`edit_file` 无 `replaceAll`；<br/>3）异步流包在 `spawn_blocking(block_on)` 中易耗尽阻塞线程池。 |
| **终端内轻量 AI 与可控性** | [terminal-command-block-overlay.tsx](../../src/components/terminal/terminal-command-block-overlay.tsx)、[command-palette.tsx](../../src/components/command-palette.tsx)、[ai-context-meter.tsx](../../src/components/ai/workspace/ai-context-meter.tsx)、[use-ai-session-controller.ts](../../src/components/ai/workspace/use-ai-session-controller.ts) | 1）无终端内联 `Cmd+K` 命令生成，失败块诊断藏在 6px 悬浮红点后；<br/>2）无手动 `/compact`、无视觉旧图裁剪策略、命令面板零 AI 动作、无跨标签全局等待任务入口；<br/>3）前端单文件控制器超过 3,000 行。 |

### 1.1 非目标与安全红线（Explicit Non-Goals）

1. **零妥协安全底线**：任何白名单、自动放行、缓存优化、规则加载或 MCP 池化均不得绕过硬拒绝规则（`sudoers`、远端普通会话提权、系统目录整树删除、ShellSpan 运行时目录保护）、敏感路径检测与输出脱敏。
2. **不破坏 Event v5 历史兼容**：新增字段均须可选且向后兼容旧 JSONL 日志，不修改存储目录名与现有 `format.json` 校验契约。
3. **分阶段独立交付**：每个 Phase 均可单独通过测试、构建与回归验收，不搞“一次性改 60 个文件”的高风险大爆炸变更。

---

## 2. 总体演进路线图

```mermaid
flowchart LR
    P1["Phase 1: 缓存保真、消除冗余与缺陷修复"] --> P2["Phase 2: 审批减负、会话白名单与 Plan Mode"]
    P2 --> P3["Phase 3: MCP 常驻/发现 + AGENTS.md 与主机记忆"]
    P3 --> P4["Phase 4: 轻量模型路由、Fleet 真并行与管线提速"]
    P4 --> P5["Phase 5: 终端 Cmd+K、手动压缩与前端拆分"]
```

| 阶段 | 核心交付 | 预计变更规模 | 协议/Schema 影响 | 风险等级 |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 1** | 缓存断点修复、`prompt_cache_key`、Skills 轮内缓存、消除重复组装/双 prepare、修 4 个明确缺陷（含队列原地编辑挂载） | ~12 文件（Rust + TS + 1 协议文档修正） | 无事件格式破坏；仅内存字段与文档计数对齐 | **低** |
| **Phase 2** | 审批长 TTL + 快捷键、会话级命令前缀/工具白名单、扩展本地只读自动放行、一等公民 `Plan` 模式 + `AiTaskStrip` 详情 | ~16 文件（Rust + TS + i18n + 协议） | `AgentSessionPermissionMode` 新增 `Plan` 枚举；会话白名单事件/命令 | **中** |
| **Phase 3** | MCP `stdio` 连接池 + 工具发现/索引 + Streamable HTTP；工作区 `AGENTS.md` 加载 + 主机级运维记忆 | ~18 文件（Rust + DB/Profile + TS + i18n） | MCP 配置扩展；新增受控规则上下文注入与 Profile 记忆字段 | **中** |
| **Phase 4** | 辅助轻量模型与 Fallback 路由、Fleet 按波次并发、只读子代理受限只读命令、`search_text` 正则/`edit_file` `replaceAll`、流式移除 `block_on` 与内存先推 | ~16 文件（Rust + LLM Route + TS） | 路由配置新增可选字段；工具 Schema 兼容扩展 | **中高** |
| **Phase 5** | 终端 `Cmd+K` 内联浮层、一键诊断失败命令、命令面板 AI 动作、手动 `/compact`、检查点会话配额与远程 `chmod`、前端大组件拆解 | ~20 文件（前端为主 + 少量 Rust） | 新增 `agent_runtime_compact` 与 inline command 命令 | **中** |

---

## 3. 分阶段详细实施方案

---

### Phase 1：缓存保真、消除每步冗余与现存缺陷修复

#### 1.1 任务拆解与技术设计

##### T1.1 Anthropic Prompt Cache 断点修复 & OpenAI `prompt_cache_key`
- **问题定位**：
  - [step.rs](../../src-tauri/src/agent_runtime/driver/step.rs#L426-L452) 在 `request.messages` 末尾直接 push `ModelMessage::User { content }` 作为临时任务计划提醒与子代理步数/预算提醒。
  - [anthropic/mod.rs](../../src-tauri/src/llm/adapters/anthropic/mod.rs#L277-L302) 的 `attach_message_cache_breakpoint` 总是将唯一消息断点打在最后一条 `user` 消息上，导致该断点每次都落在易变尾部。
  - [responses/mod.rs](../../src-tauri/src/llm/adapters/responses/mod.rs#L220-L309) 未设置 `prompt_cache_key`。
- **实现方案**：
  1. 在 [types.rs](../../src-tauri/src/llm/types.rs) 中：
     - 为 `ModelMessage::User` 增加 `#[serde(default, skip_serializing_if = "is_false")] pub(crate) ephemeral: bool`（或 `#[serde(skip)]`，不影响任何已落盘 JSONL）。
     - 为 `ModelRequest` 增加 `#[serde(default, skip_serializing_if = "Option::is_none")] pub(crate) prompt_cache_key: Option<String>`。
  2. 在 [step.rs](../../src-tauri/src/agent_runtime/driver/step.rs) 中：
     - 构造 `task_plan_progress_reminder_message` 与 `child_budget_reminder_message` 时设置 `ephemeral: true`。
     - 组装请求时填入基于 `session_id` 的稳定 `prompt_cache_key`（如 `shellspan-<sha256前16位>`，不含任何敏感信息）。
  3. 在 [anthropic/mod.rs](../../src-tauri/src/llm/adapters/anthropic/mod.rs) 中：
     - 转换 `ModelMessage` 时保留每条消息的 `ephemeral` 标记；`attach_message_cache_breakpoint` **跳过所有 `ephemeral` 尾部消息**，将断点打在**最后一条非临时 `user` 消息**的可缓存内容块上（Anthropic 最多支持 4 个断点，现有 `system` + `tools` + `last durable user` 恰好 3 个，稳定命中整个累积历史；如有连续多轮且总断点数 <= 4，可选在倒数第二条非临时 `user` 消息补第 4 断点以兼容最后一步被工具结果扩展的场景）。
  4. 在 [responses/mod.rs](../../src-tauri/src/llm/adapters/responses/mod.rs) 中：
     - 当 `request.prompt_cache_key` 非空且目标路由支持（官方 OpenAI Responses 或声明兼容）时，写入 `body["prompt_cache_key"]`。

##### T1.2 消除每步三重冗余（Skills 轮内缓存 + 预组装复用 + 并行双 `prepare_native` 消除）
- **实现方案**：
  1. **Skills 轮内观测缓存**（[skill_runtime.rs](../../src-tauri/src/agent_runtime/skill_runtime.rs)）：
     - 在 `AgentSkillRuntime` 维护 `turn_cache: Mutex<HashMap<String, CachedTurnObservation>>`，键为 `session_id`，值为 `(turn_id, SkillReadResult)`。
     - `prepare_step(entry, turn_id, step_id)` 若命中同一 `(session_id, turn_id)` 且缓存未失效，直接复用上次观测结果，不再每步触发本地磁盘或远程 SFTP 目录扫描。
     - 当触发 `propose_skill` 保存成功、显式刷新命令、或进入新 `turn_id` / 会话关闭时清理对应缓存项。
  2. **消除并行工具双 `prepare_native` 与循环内 `all_events` 克隆**（[tool_pipeline.rs](../../src-tauri/src/agent_runtime/tool_pipeline.rs#L1475-L1730)）：
     - 在 `process_model_calls` 中，当 `running` 非空且探测下一个调用能否并发时，如果探测 `prepare_native(&request)` 成功且 `can_overlap == true`，**直接保留并使用该 `PreparedNativeCall` 进入 `before_tool` 校验与派发**，不再丢弃后再调一次 `prepare_native`；仅当 `can_overlap == false` 时释放租约并进入 `draining_barrier`。
     - 将循环内多处 `self.sessions.all_events(&entry.session_id)` 改为 `self.sessions.read_events(...)` 借用检查，避免长会话每次工具准入克隆完整事件数组。
  3. **合并 `apply_pre_step_hooks` 与 `assemble_fresh_step_request` 的重复组装**（[driver.rs](../../src-tauri/src/agent_runtime/driver.rs#L1045-L1160)、[step.rs](../../src-tauri/src/agent_runtime/driver/step.rs#L301-L455)）：
     - 抽取共享组装助手，避免在无需压缩且未修改 surface 时同一步内重复两次 `assemble_model_input` + `sync_terminal_execution_context_for_window` + `estimate_request_budget`。

##### T1.3 修复 4 个明确缺陷与断层
1. **`TurnEnd` 语义压缩回退对齐**（[compaction.rs](../../src-tauri/src/agent_runtime/compaction.rs#L892-L936)）：
   - 当 `summarizer.summarize_to_budget` 返回 `summary.failure.is_some()` 时，只要 `boundary` 是合法安全边界（`is_completed_step_boundary` **或** `is_completed_turn_boundary`），均允许回退至确定性 `render_checkpoint(&checkpoint, MAX_COMPACTION_SUMMARY_BYTES)`，并在 provenance 中标注 `"boundary": "completedStep" | "completedTurn"`，避免因摘要模型临时故障直接把会话锁死在 `contextBudgetExceeded`。
2. **保留截断时的 Usage 统计**（[driver.rs](../../src-tauri/src/agent_runtime/driver.rs)、[step.rs](../../src-tauri/src/agent_runtime/driver/step.rs)）：
   - 在 `PartialContentAccumulator` 中捕获并归并流式阶段所有 `StreamDelta::Usage` 事件；触达 `OUTPUT_LIMIT` 错误时将已累积 `usage` 透传给 `settle_output_limit`，在不破坏任何适配器错误契约（保留 `RequestFailure` 证据）的前提下，一次性修复 Anthropic、OpenAI Responses、ChatCompletions、Ollama 四家服务商截断时的用量丢失问题。
3. **队列编辑 UX 核验说明**：
   - 核查提交历史 `92f80a0e` 及回归测试 [ai-workspace-inbox-history.test.tsx](../../src/components/ai/__tests__/ai-workspace-inbox-history.test.tsx) 后确认：点击编辑将队列项召回至主 Lexical 富文本输入框（保留 `@` 文件引用、`/` Skill 补全与工具栏状态）是刻意的 UX 设计，不回退为纯 `<textarea>` 的 `AiQueueEditComposer`。
4. **文档计数对齐**：
   - 更新 [turn-and-task-plan.md](../../protocol/agent/runtime/turn-and-task-plan.md#L107-L109) 为 `25 built-in native / 23 synthetic` 与清单一致。

#### 1.2 Phase 1 拟修改文件清单、原因及影响范围

| 文件 | 修改原因 | 影响范围 |
| :--- | :--- | :--- |
| [src-tauri/src/llm/types.rs](../../src-tauri/src/llm/types.rs) | `ModelMessage::User` 新增 `ephemeral` 标记；`ModelRequest` 新增 `prompt_cache_key` | LLM 请求内存结构（序列化默认跳过，不改持久化日志） |
| [src-tauri/src/llm/adapters/anthropic/mod.rs](../../src-tauri/src/llm/adapters/anthropic/mod.rs) | 缓存断点跳过尾部 `ephemeral` 提醒，锚定最后持久消息 | Anthropic 缓存命中率，不改变消息正文 |
| [src-tauri/src/llm/adapters/responses/mod.rs](../../src-tauri/src/llm/adapters/responses/mod.rs) | 下发 `prompt_cache_key`（并补齐 `UserImages` 编码或能力测试校验） | OpenAI Responses 缓存路由 |
| [src-tauri/src/llm/adapters/chat_completions/mod.rs](../../src-tauri/src/llm/adapters/chat_completions/mod.rs) | `Length` 正常返回 `ModelResponse` 保留 `usage` | ChatCompletions 输出截断续写与用量统计 |
| [src-tauri/src/llm/adapters/ollama/mod.rs](../../src-tauri/src/llm/adapters/ollama/mod.rs) | `done_reason == "length"` 正常返回 `ModelResponse` 保留 `usage` | Ollama 输出截断续写与用量统计 |
| [src-tauri/src/agent_runtime/driver.rs](../../src-tauri/src/agent_runtime/driver.rs) | 消除 `pre_step` 冗余组装；清理未使用 `_failures` | 主驱动循环每步延迟 |
| [src-tauri/src/agent_runtime/driver/step.rs](../../src-tauri/src/agent_runtime/driver/step.rs) | 临时提醒标 `ephemeral: true`；填入 `prompt_cache_key` | 主/子代理请求构建 |
| [src-tauri/src/agent_runtime/skill_runtime.rs](../../src-tauri/src/agent_runtime/skill_runtime.rs) | 引入按 `(session_id, turn_id)` 的 Skills 观测缓存与失效 | 消除每步磁盘/SFTP 重扫 |
| [src-tauri/src/agent_runtime/tool_pipeline.rs](../../src-tauri/src/agent_runtime/tool_pipeline.rs) | 消除并行工具双 `prepare_native` 与循环内 `all_events` 克隆 | 工具管线吞吐与 CPU/内存开销 |
| [src-tauri/src/agent_runtime/compaction.rs](../../src-tauri/src/agent_runtime/compaction.rs) | 允许 `TurnEnd` 边界在语义摘要失败时回退至确定性提取式检查点 | 长会话压缩稳定性 |
| [src/components/ai/workspace/ai-composer-seat.tsx](../../src/components/ai/workspace/ai-composer-seat.tsx) | 挂载 `AiQueueEditComposer` 实现队列项原地编辑 | 仅影响 AI 队列编辑交互 |
| [protocol/agent/runtime/turn-and-task-plan.md](../../protocol/agent/runtime/turn-and-task-plan.md) | 同步 25 native / 23 synthetic 工具数量描述 | 协议文档一致性 |

#### 1.3 Phase 1 验证标准
- 新增 Rust 单元测试：
  - Anthropic 含 `ephemeral` 尾部提醒时，cache breakpoint 落在倒数第二条（持久）user 消息上，而非临时提醒上。
  - OpenAI Responses 请求携带稳定 `prompt_cache_key`。
  - ChatCompletions / Ollama 在 `length` 截断时保留 `usage` 并进入自动续写。
  - `SkillRuntime` 同一 turn 内连续 3 步仅触发 1 次底层 `read_skills`，新 turn 或 `propose_skill` 保存后刷新。
  - 并行只读工具调用仅触发 1 次 `prepare_native`。
  - `TurnEnd` 边界语义摘要失败后成功回退提取式检查点。
- 新增前端单测：队列编辑打开 `AiQueueEditComposer`、保存后保持队列顺序且不覆盖主 Composer 草稿。
- 执行：`cargo test --manifest-path src-tauri/Cargo.toml`、`cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`、`pnpm test`、`pnpm build`、`pnpm review:frontend`。

---

### Phase 2：审批减负、会话级白名单与一等公民 Plan Mode

#### 2.1 核心设计（代码核验后定稿）
1. **审批超时与快捷交互**：
   - `DEFAULT_NATIVE_APPROVAL_TTL_MS` 从 `60_000`（1 分钟）提升至 **`300_000`（5 分钟）**，与 `MAX_CAPABILITY_TTL_MS` 上限自然对齐，不放宽单次能力令牌安全边界；保留测试钩子 `TEST_NATIVE_APPROVAL_TTL_MS` 与断开/取消/策略变更即时失效语义。
   - [ai-approval-panel.tsx](../../src/components/ai/workspace/ai-approval-panel.tsx) 在卡片区域支持 `Cmd/Ctrl+Enter` 批准、`Esc` 拒绝（不抢占 `.xterm` 焦点，展开拒绝备注时沿用备注区按键语义）。
2. **会话级白名单（Session Allowlist — “本会话允许同类操作”）**：
   - 保留 [auto_review.rs](../../src-tauri/src/agent_runtime/native/auto_review.rs) 既有的零信任默认只读策略（含 Windows `local_commands_require_manual_approval_on_non_unix_platforms` 与 Unix `/bin/*` 无壳执行防 `.git/config` 钩子注入不变量）。
   - 在 `AgentToolPipeline` 维护按 `session_id` 隔离的内存 `SessionAllowlist`（随会话终止、归档或目标切换自动清空）：
     - `CommandPrefix { target_id, executable, subcommand }`：仅允许单条无链式/无管道/无重定向/无展开字面命令提取规范化前缀（如 `git status`、`pnpm test`、`cargo test`）；明确禁止 `sh/bash/zsh/cmd/powershell/python/node/ruby/perl/sudo/su/rm/chmod/chown/dd/mkfs` 等通用解释器或高危命令入表。
     - `Tool { target_id, tool_name }`：仅限非破坏性普通工具，禁止 `trash_file`、`write_terminal_input` 与 `sudo` 入表。
     - 命中白名单时**仍强制要求** `sensitive_path_count == 0`、`critical_path_count == 0`、非 `elevated`、非 `Destructive`，且必须通过全部 `call_policy` / `shell_guard` 硬拒绝规则。
   - `AgentToolDecisionInput` 扩展可选 `allow_for_session: Option<bool>`（向后完全兼容现有 `agent_runtime_decide_tool` IPC），前端审批卡在可推导安全规则时展示“本会话允许”按钮并注明匹配规则前缀。
3. **一等公民 Plan Mode（只读规划模式）**：
   - `AgentSessionPermissionMode` 与 `AgentPermissionModeNative` 新增 `Plan`（`rank = 0`）：
     - 后端在 `Plan` 模式下自动裁剪一切写工具与破坏性工具（仅保留只读文件/目录/搜索/诊断、`read_tool_result`、`update_plan`、`skill`、`ask_user_question`、`app_inspect`），原生侧对任何非只读 Effect（`StateChange` / `Destructive` / `ExternalSideEffect`）硬拒绝并提示模型当前为只读规划模式。
     - 系统提示词仅在 `Plan` 模式下附加精简规划指令（不影响默认模式 12,800 Token 预算上限）。
   - 前端 `AGENT_PERMISSION_MODES` 新增 `'plan'`，[agent-permission-selector.tsx](../../src/components/ai/agent-permission-selector.tsx) 支持切换 `Plan` 模式，同步更新 `zh-CN.ts` / `en-US.ts` 双语文案。
4. **`AiTaskStrip` 展示步骤 `detail`**：
   - [ai-task-strip.tsx](../../src/components/ai/workspace/ai-task-strip.tsx) 展开列表时展示步骤非空 `detail`（采用自然换行，不使用 `text-balance`/`text-pretty`），让规划模式与多步任务的详细说明直接可见。

#### 2.2 Phase 2 验证标准
- Rust 回归测试：会话白名单命中/绕过防护（敏感路径、管道注入、`sudo` 均拒绝自动放行）；Plan 模式工具裁剪与写工具硬拦截；新本地只读命令自动放行与注入拒绝用例。
- 前端回归测试：审批卡快捷键与白名单选项、Plan 模式切换、`AiTaskStrip` 详情展开、双语文案键一致性检查。

---

### Phase 3：MCP 常驻化与动态发现 + 项目规则与主机级运维记忆

#### 3.1 核心设计
1. **MCP 长驻连接池与动态发现**（[mcp.rs](../../src-tauri/src/agent_runtime/native/mcp.rs)、[native_adapter.rs](../../src-tauri/src/agent_runtime/native_adapter.rs)）：
   - 引入 `McpServerPool`（按 `(workspace_root, server_id, config_hash)` 复用已握手 `stdio` 子进程，空闲 5 分钟自动回收，异常退出自动清理重建）。
   - 增加只读元数据发现接口（并在非沙箱且配置了 MCP 的会话中注入紧凑的 server/tool 名称摘要或暴露只读 `list_mcp_tools`，消除盲调同时避免全量 Schema 膨胀上下文）。
   - 扩展 `McpTransportNative` 支持 `StreamableHttp`（含 SSE 响应解析、系统钥匙串 Bearer Token 注入、保留禁用环境变量与私有网段/代理策略校验）。
2. **项目规则（`AGENTS.md` / `.shellspan/rules/*.md`）**：
   - 在会话首轮（或工作区根绑定变化时）按固定顺序读取项目根下 `AGENTS.md`（若不存在可兼容回退读取 `.shellspan/rules/*.md`），受字节上限（如 16 KiB）与 `redaction` 校验保护，以 `shellspan.project-rules.v1` 稳定上下文块注入，保持前缀缓存稳定。
3. **主机级运维记忆（Host Memory）**：
   - 在 Saved Connection Profile 数据模型与主机设置页新增可选 `agentNotes` / `runbookMemory`（纯非敏感运维上下文：部署目录、关键服务、日志路径、变更禁忌；保存时执行敏感词/密钥特征拦截提示）。
   - 绑定该远程 Profile 的 Agent 会话自动将脱敏后的主机备忘注入稳定前缀，实现“连上哪台机，Agent 就天然懂哪台机的环境”。

---

### Phase 4：多模型分层路由、Fleet 真并行与工具/流式管线提速

#### 4.1 核心设计
1. **辅助模型与 Fallback 路由**（[catalog.rs](../../src-tauri/src/llm/catalog.rs)、[routes.rs](../../src-tauri/src/llm/routes.rs)、[llmRoutesStore.ts](../../src/stores/llmRoutesStore.ts)）：
   - 支持配置可选 `utilityModel`（优先用于语义压缩、会话标题、`Explorer`/`Diagnostician`/`Verifier` 只读子代理，未配置时回退主模型）。
   - 支持按路由配置 `fallbackRouteId`，在主路由连续 429/5xx 耗尽重试后可选切换备用路由（并隔离 Replay 域）。
2. **Fleet 波次真并行与异步子代理**（[subagent.rs](../../src-tauri/src/agent_runtime/subagent.rs)）：
   - `run_fleet` 改为按 `canary_size` / `wave_size` 使用 `FuturesUnordered` + 有界并发度并行执行同波次目标，单目标仍遵守 `Explorer -> Operator -> Verifier -> Reviewer` 顺序与失败阈值门控。
   - 允许只读子代理角色使用受限只读命令通道（复用 `remote_readonly_cmd` / 本地安全只读校验），避免为只读查询过度授权 `Operator`。
3. **工具易用性与流式低延迟改造**：
   - `search_text` 增加可选 `regex: bool`（使用 Rust `regex` 引擎并限制最大表达式大小与超时保护）；`edit_file` 增加可选 `replaceAll: bool`。
   - `ModelStreamSink::emit` 改为无阻塞 bounded channel 投递，移除 [step.rs](../../src-tauri/src/agent_runtime/driver/step.rs#L787-L810) 中的 `spawn_blocking(block_on)`。
   - 流式 delta 先发内存事件至前端（立即渲染），后台异步批刷盘，在步结束、工具准入与审批屏障执行持久化栅栏（`flush + sync_data`），消除 50–80ms 逐帧抖动。

---

### Phase 5：终端内轻量 AI 协同、上下文可控化与前端架构瘦身

#### 5.1 核心设计
1. **终端内联 `Cmd+K` 命令生成浮层**：
   - 在终端视图内按 `Cmd/Ctrl+K` 呼出轻量浮层，携带当前终端上下文（OS/Shell/CWD/最近 20 行脱敏输出），直连快速模型流式生成命令，支持一键插入命令行（复用安全粘贴，不自动回车）或一键转为完整 Agent 会话。
2. **失败命令快捷诊断 & Command Palette 集成**：
   - 绑定全局快捷键诊断最近非零退出命令，并在命令块红点外增加非侵入式快捷入口；在 [command-palette.tsx](../../src/components/command-palette.tsx) 注册 AI 面板开关、Focus 模式、新建会话、切换会话与快捷 Skill 动作。
3. **上下文掌控与检查点完善**：
   - [ai-context-meter.tsx](../../src/components/ai/workspace/ai-context-meter.tsx) 与 `/` 菜单支持手动触发 `/compact`；视觉长会话压缩时支持折叠历史图片避免 [surface.rs](../../src-tauri/src/agent_runtime/surface.rs#L138-L155) 无限累积。
   - [checkpoint.rs](../../src-tauri/src/agent_runtime/native/checkpoint.rs) 改为按会话独立配额（如每会话 64 条 / 总上限放宽至 512 条），[filesystem.rs](../../src-tauri/src/agent_runtime/native/filesystem.rs#L1636-L1642) 补齐远程 SFTP 恢复时还原 Unix 权限。
4. **前端巨石拆分与全局任务视角**：
   - 将 [use-ai-session-controller.ts](../../src/components/ai/workspace/use-ai-session-controller.ts)（3,028 行）按子域拆分为队列、审批/提问、子代理导航、流投影 4 个独立 Hook；[ai-tool-presentation.tsx](../../src/components/ai/workspace/ai-tool-presentation.tsx)（3,179 行）拆为工具卡片注册表；工作区顶部增加跨标签 `Waiting / Running` 全局任务提示。

---

## 4. 实施节奏与验收门禁

每个 Phase 实施完成后的统一门禁：

1. **后端**：`cargo test --manifest-path src-tauri/Cargo.toml`、`cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`、`pnpm check:rust:includes`、`pnpm check:llm:catalog`
2. **前端**：`pnpm test`、`pnpm build`、`pnpm review:frontend`、`pnpm check:ai-styles`
3. **协议同步**：凡涉及事件/工具/预算/交互契约变更，同步更新 `protocol/agent/runtime/` 对应文档与 schema 测试。
