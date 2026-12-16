# Phase 5A（第 1 档）实施方案

本文档细化 [agent-flow-optimization-plan.md](./agent-flow-optimization-plan.md) 中 **Phase 5 第 1 档**（高收益、低风险、边界清晰的三项能力）的架构设计、文件改动清单与验收标准。

> 范围说明：本方案聚焦 **手动 `/compact` 与上下文仪表盘一键压缩**、**Command Palette AI 快捷动作**、**检查点按会话独立配额与远程 SFTP 权限还原**；不包含终端内联命令生成浮层（Phase 5B）及前端大文件拆分（暂缓）。

---

## 1. 工作项详细设计

### 1.1 手动 `/compact` 与上下文仪表盘一键压缩

#### 后端设计
- **Runtime 入口**（`src-tauri/src/agent_runtime/runtime.rs`）：
  - 新增 `pub(crate) async fn compact_session(&self, session_id: &str) -> Result<AgentCompactionOutcome, String>`。
  - **前置门禁**：
    1. 校验会话存在且已挂载 `AgentEntry`，且当前状态为 `AgentSessionStatus::Idle`（运行中、等待审批/提问或已终止的会话拒绝手动压缩，返回明确错误 `COMPACT_REQUIRES_IDLE_SESSION`）。
    2. 复用 Phase 4 的 `entry.prepare_utility_model()` 构造 `compactions.with_model(...)`（辅助模型不可用时自动回退主模型）。
    3. 根据当前活动模型计算 `ModelSurfaceBudget`（`estimate_request_budget`），调用 `compactions.compact(session_id, &turn_id, &step_id, None, "manualCompact", &budget, true, &cancellation)`。
    4. 利用 Phase 1 的 `TurnEnd` 兜底策略：即使语义摘要模型短暂失败，也能安全降级为 `boundedExtractiveCheckpoint` 而非静默丢失上下文；若没有已完成的轮次可供压缩，返回明确错误 `NOTHING_TO_COMPACT`。
- **Tauri Command 注册**（`src-tauri/src/agent_runtime/commands.rs`、`src-tauri/src/lib.rs`）：
  - 新增 `agent_runtime_compact_session(session_id: String)` 并在 `tauri::generate_handler!` 中注册。

#### 前端设计
- **IPC 与会话适配器**（`src/lib/ipc/tauri.ts`、`src/lib/ai/session-adapter.ts`、`src/lib/ai/agent-session-adapter.ts`）：
  - 新增 `invokeCompactAgentSession(sessionId: string)` 类型化 IPC 封装，并在 `AiSessionAdapter` 暴露可选 `compactSession(sessionId: string)`。
- **双入口交互**：
  1. **Composer `/compact` 指令**（`src/components/ai/workspace/use-ai-session-controller.ts`）：
     - 用户在输入框提交纯文本 `/compact`（去首尾空白、无图片附件）时，前端拦截并直接调用 `compactSession()`，清空草稿，不向模型发送普通用户消息。
  2. **上下文仪表盘一键按钮**（`src/components/ai/workspace/ai-context-meter.tsx`、`ai-composer-seat.tsx`、`ai-workspace-root.tsx`、`ai-workspace-controller.tsx`）：
     - 在 `AiContextMeter` 的 Popover 底部新增简洁紧凑的「压缩上下文」按钮（`size="sm"`、`variant="outline"`，无装饰图标，仅执行中展示 `Spinner`；会话空闲且存在活动会话时可点，运行中禁用）。
- **反馈与错误处理**：
  - 遵循一次性操作使用 Toast 的规范：压缩成功提示已压缩上下文；返回 `NOTHING_TO_COMPACT` 或 `COMPACT_REQUIRES_IDLE_SESSION` 时通过 `src/lib/ai/error-message.ts` 展示可读的双语提示，避免重复 Toast。

---

### 1.2 Command Palette 集成 AI 快捷动作

- **动作注册**（`src/components/command-palette.tsx`）：
  - 新增 `ai` 分组（或在 `navigation` 分组顶部集中展示，含完整中英文搜索关键字），注册 3 个高频 AI 动作：
    1. **打开 / 关闭 AI 面板**（`ai-toggle-panel`）：根据当前页面区域（`workbench` / `terminal`）调用 `useAiPanelStore.getState().toggleOpen(section)`；若当前处于 Focus 模式则直接提示或切回终端侧栏。
    2. **新建 AI 对话**（`ai-new-conversation`）：确保对应侧栏 AI 面板展开并触发新会话事件（复用 `shellspan:new-ai-session` 事件或 `ai-workspace-controller` 既有 `controller.newSession` 入口）。
    3. **进入 / 退出 Focus 模式**（`ai-toggle-focus`）：根据 `useFocusStore.getState().enabled` 动态显示「进入 Focus 模式」或「退出 Focus 模式」，分别调用 `enter()` / `leave()`。
- **双语与测试**：
  - 同步更新 `src/locales/zh-CN.ts` 与 `src/locales/en-US.ts`；
  - 补充 `command-palette` 单元测试覆盖 3 项 AI 动作的可见性、关键字检索与状态联动。

---

### 1.3 检查点按会话独立配额 + 远程 SFTP 权限还原

- **按会话独立配额**（`src-tauri/src/agent_runtime/native/checkpoint.rs`）：
  - 将单一全局上限 `MAX_CHECKPOINTS = 128` 调整为两级配额：
    - `MAX_CHECKPOINTS_PER_SESSION: usize = 64`（每个 `task_id` 独立保留最多 64 条）
    - `MAX_CHECKPOINTS_TOTAL: usize = 512`（全局上限）
    - `MAX_CHECKPOINT_BYTES: u64 = 256 * 1024 * 1024`（256 MiB 总备份上限）
  - `enforce_capacity_locked` 先按各 `task_id` 淘汰超过 64 条的最旧记录，再在总量超过 512 条或总字节超过 256 MiB 时按全局最旧淘汰，防止高频写文件会话把其他会话的撤销点挤掉。
  - 移除 `LoadedCheckpointNative.permissions` 的 `#[cfg(any(unix, test))]` 限制，使 Windows 客户端操作远程 Linux 主机时也能携带原始 Unix 权限位。
- **远程 SFTP 恢复 Unix 权限**（`src-tauri/src/agent_runtime/native/filesystem.rs`）：
  - 在 `restore_loaded_checkpoint_native` 的 `Some(original)` 分支，除现有本地 `fs::set_permissions` 外，对 `AgentToolTargetNative::Remote` 补齐 `sftp.setstat(&resolved_path, ssh2::FileStat { perm: Some(mode & 0o7777), .. })`（与 `filesystem.rs:3134` 已有写入权限保留实现保持一致），确保恢复脚本或受限配置文件时不丢失执行位/私密权限位。

---

## 2. 拟修改文件清单、原因及影响范围

### 后端（Rust，5 个文件）
| 文件 | 修改原因 | 影响范围 |
|---|---|---|
| `src-tauri/src/agent_runtime/runtime.rs` | 新增 `compact_session` 方法（校验空闲状态、复用 `prepare_utility_model`、调用 `AgentCompactionManager::compact`）及单元测试 | 仅新增手动压缩入口，不影响自动压缩逻辑 |
| `src-tauri/src/agent_runtime/commands.rs` & `src-tauri/src/lib.rs` | 新增并注册 `agent_runtime_compact_session` Tauri command | 新增 1 个只读/压缩 IPC 命令 |
| `src-tauri/src/agent_runtime/native/checkpoint.rs` | 升级为按会话独立配额（64/会话、512/全局、256 MiB）；移除 `LoadedCheckpointNative.permissions` 平台限制；新增配额回归测试 | 仅影响文件检查点淘汰策略，元数据格式完全向后兼容 |
| `src-tauri/src/agent_runtime/native/filesystem.rs` | `restore_loaded_checkpoint_native` 补齐远程 SFTP `sftp.setstat` 权限还原；补充权限还原测试 | 仅影响远程文件检查点回滚 |

### 前端（TypeScript / React，11 个文件）
| 文件 | 修改原因 | 影响范围 |
|---|---|---|
| `src/lib/ipc/tauri.ts` | 新增 `invokeCompactAgentSession` 适配器 | IPC 适配层 |
| `src/lib/ai/session-adapter.ts` & `src/lib/ai/agent-session-adapter.ts` | 在会话适配器接口与实现中暴露可选 `compactSession` | Agent 会话适配层 |
| `src/lib/ai/error-message.ts` | 映射 `NOTHING_TO_COMPACT`、`COMPACT_REQUIRES_IDLE_SESSION` 为可读双语文案 | AI 错误提示映射 |
| `src/components/ai/workspace/use-ai-session-controller.ts` | 新增 `compactSession`、`compacting` 状态；拦截纯 `/compact` 提交并给出 Toast 反馈 | AI 会话控制器 |
| `src/components/ai/workspace/ai-context-meter.tsx`、`ai-composer-seat.tsx`、`ai-workspace-root.tsx`、`ai-workspace-controller.tsx` | 透传 `onCompact` / `compacting`；在 `AiContextMeter` Popover 底部增加紧凑「压缩上下文」按钮；监听 `shellspan:new-ai-session` | AI 上下文仪表盘与工作区壳层 |
| `src/components/command-palette.tsx` | 注册「开关 AI 面板」「新建 AI 对话」「进入/退出 Focus 模式」3 项快捷动作 | 命令面板 |
| `src/locales/zh-CN.ts` & `src/locales/en-US.ts` | 同步新增手动压缩、错误提示与命令面板 AI 动作双语文案 | 国际化词条（保持键集严格一致） |

### 测试（3 个文件）
- `src/components/ai/__tests__/ai-context-meter.test.tsx`（或现有上下文仪表盘测试）：覆盖手动压缩按钮可用/禁用态、加载态与点击回调。
- `src/components/__tests__/command-palette.test.tsx`（或既有命令面板测试）：覆盖 3 项 AI 快捷动作渲染与执行。
- `src/locales/__tests__/locale-key-set.test.ts`：验证双语键集一致。

---

## 3. 验收标准与门禁

1. **后端**：
   - `cargo test --manifest-path src-tauri/Cargo.toml`（重点覆盖 `checkpoint`、`filesystem` 远程恢复权限、`compact_session` 手动压缩）
   - `cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check`
   - `pnpm check:rust:includes`、`pnpm check:llm:catalog`、`pnpm check:ci:static`
2. **前端**：
   - 新增及关联 Vitest 单测全部通过（含 `locale-key-set.test.ts`、`agent-runtime-architecture.test.mjs`）
   - `pnpm check:ai-styles`、`pnpm build` 通过
3. **视觉与交互验收**：
   - 通过 Playwright 实渲染截图审查 **更新后的 `AiContextMeter` Popover（含压缩按钮、宽/窄容器与浅/深主题）** 与 **Command Palette AI 动作分组**，核对按钮高度、无装饰图标、自然换行与对比度。
