use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use async_trait::async_trait;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[cfg(test)]
use super::ModelMessage;
use super::{
    is_terminal_call_blocked, is_terminal_target_unavailable, AgentActiveScope,
    AgentAfterToolContext, AgentAfterToolDecision, AgentArtifactStore, AgentBeforeToolContext,
    AgentBeforeToolDecision, AgentEntry, AgentHookBus, AgentInboxLane, AgentInboxMessage,
    AgentLifecyclePhase, AgentMessageSource, AgentPlanStep, AgentRecoveryState,
    AgentRecoveryStatus, AgentScopedPayload, AgentSessionEffect, AgentSessionEventPayload,
    AgentSessionStatus, AgentSessionStore, AgentSessionTarget, AgentToolApprovalStatus,
    AgentToolExecutionStatus, AgentToolResultStatus, ModelRequest, ModelToolCall, RecordedToolCall,
};

mod approval;
mod ephemeral;
mod recovery;

use ephemeral::{
    has_ephemeral_input_rejection, split_terminal_observation_for_persistence,
    EphemeralTerminalResult, EphemeralTerminalResultStore,
};

pub(crate) const DEFAULT_NATIVE_APPROVAL_TTL_MS: u64 = 300_000;

#[cfg(all(test, unix))]
static TEST_NATIVE_APPROVAL_TTL_MS: std::sync::LazyLock<Mutex<HashMap<String, u64>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn native_approval_ttl_ms(session_id: &str) -> u64 {
    #[cfg(all(test, unix))]
    {
        TEST_NATIVE_APPROVAL_TTL_MS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(session_id)
            .copied()
            .unwrap_or(DEFAULT_NATIVE_APPROVAL_TTL_MS)
    }
    #[cfg(not(all(test, unix)))]
    {
        let _ = session_id;
        DEFAULT_NATIVE_APPROVAL_TTL_MS
    }
}

#[cfg(all(test, unix))]
pub(crate) struct NativeApprovalTtlGuard {
    session_id: String,
    previous: Option<u64>,
}

#[cfg(all(test, unix))]
impl Drop for NativeApprovalTtlGuard {
    fn drop(&mut self) {
        let mut overrides = TEST_NATIVE_APPROVAL_TTL_MS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match self.previous {
            Some(previous) => {
                overrides.insert(self.session_id.clone(), previous);
            }
            None => {
                overrides.remove(&self.session_id);
            }
        }
    }
}

#[cfg(all(test, unix))]
pub(crate) fn override_native_approval_ttl_for_test(
    session_id: impl Into<String>,
    ttl_ms: u64,
) -> NativeApprovalTtlGuard {
    let session_id = session_id.into();
    let previous = TEST_NATIVE_APPROVAL_TTL_MS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(session_id.clone(), ttl_ms);
    NativeApprovalTtlGuard {
        session_id,
        previous,
    }
}
const MAX_INLINE_TOOL_DATA_BYTES: usize = 32 * 1024;
const DEFAULT_PARALLEL_TOOL_CALLS: usize = 4;
const MAX_PARALLEL_TOOL_CALLS: usize = 16;
const EPHEMERAL_INPUT_RECOVERY_REQUIRED: &str = "ephemeralInputRecoveryRequired: repeated historical input was rejected before execution. Automatic retries stopped; provide the intended command or clarify the task to continue.";

/// Owns registry cleanup until execution consumes the token or pending approval takes ownership.
struct PreparedLease {
    native: Arc<dyn NativeToolRuntime>,
    token: Option<String>,
}

impl PreparedLease {
    fn new(native: Arc<dyn NativeToolRuntime>, token: &str) -> Self {
        Self {
            native,
            token: Some(token.into()),
        }
    }

    fn transfer(mut self) {
        self.token = None;
    }
}

impl Drop for PreparedLease {
    fn drop(&mut self) {
        if let Some(token) = &self.token {
            self.native.abandon(token);
        }
    }
}

/// Synthetic skipped pairs do not consume child budget. All other accepted calls,
/// including preparation rejection and pending approval, reserve exactly once.
pub(crate) fn admitted_tool_calls(events: &[super::AgentSessionEvent]) -> u32 {
    let skipped = events
        .iter()
        .filter_map(|event| match &event.payload {
            AgentSessionEventPayload::ToolResult {
                call_id,
                data: Some(data),
                ..
            } if data.get("schedulerAdmission").and_then(Value::as_str) == Some("notStarted") => {
                Some((event.step_id.as_deref(), call_id.as_str()))
            }
            _ => None,
        })
        .collect::<std::collections::HashSet<_>>();
    events
        .iter()
        .filter(|event| match &event.payload {
            AgentSessionEventPayload::ToolCall { call } => {
                call.native_name.is_some()
                    || !skipped.contains(&(event.step_id.as_deref(), call.call_id.as_str()))
            }
            _ => false,
        })
        .count()
        .try_into()
        .unwrap_or(u32::MAX)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NativeToolIdempotency {
    Yes,
    No,
    Conditional,
}

#[derive(Debug, Clone)]
pub(crate) struct NativeToolRequest {
    pub(crate) session_id: String,
    pub(crate) task_id: String,
    pub(crate) goal: String,
    pub(crate) success_criteria: Vec<String>,
    pub(crate) turn_id: String,
    pub(crate) step_id: String,
    pub(crate) request_id: String,
    pub(crate) model_call: ModelToolCall,
    pub(crate) target: AgentSessionTarget,
    /// Immutable Session creation target; never grants current execution rights.
    pub(crate) scratch_target: AgentSessionTarget,
    pub(crate) permission_mode: super::AgentSessionPermissionMode,
    pub(crate) execution_surface: super::AgentExecutionSurface,
}

#[derive(Debug, Clone)]
pub(crate) struct NativeToolPreparation {
    pub(crate) token: String,
    pub(crate) call: RecordedToolCall,
    pub(crate) requires_approval: bool,
    pub(crate) prompt: String,
    pub(crate) expires_at_unix_ms: u64,
    pub(crate) idempotency: NativeToolIdempotency,
    pub(crate) parallel: bool,
    pub(crate) exclusive: bool,
}

pub(crate) type RunnerDispatchJournal =
    Box<dyn FnOnce(&mut dyn FnMut() -> Result<(), String>) -> Result<(), String> + Send>;

fn is_restricted_sudo(preparation: &NativeToolPreparation) -> bool {
    preparation.call.native_name.as_deref() == Some("exec_command")
        && preparation.call.arguments["elevated"] == serde_json::json!(true)
}

fn is_native_policy_denial(reason: &str) -> bool {
    let code = reason
        .trim_start()
        .split([':', ' ', '\n', '\r'])
        .next()
        .unwrap_or_default();
    (code.starts_with("AGENT_")
        && code.ends_with("_DENIED")
        && code
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_'))
        || matches!(
            code,
            "AGENT_MANAGED_RUNNER_ONLY"
                | "AGENT_UNSAFE_FILE_ROOT"
                | "AGENT_SANDBOX_DISABLED"
                | "AGENT_SUDO_UNAVAILABLE"
                | "AGENT_SUDO_ROOT_UNSUPPORTED"
                | "SANDBOX_READ_ONLY"
                | "SANDBOX_TOOL_UNAVAILABLE"
                | "SANDBOX_WORKSPACE_MISMATCH"
                | "LOCAL_SANDBOX_OPERATION_UNSUPPORTED"
                | "MAC_SANDBOX_DIRECT_REQUIRED"
                | "MAC_SANDBOX_PREVIEW_DIRECT_ONLY"
                | "WINDOWS_SANDBOX_DIRECT_REQUIRED"
                | "TERMINAL_REMOTE_INTERACTIVE_TOOLS_DISABLED"
        )
}

fn requires_runner_dispatch_journal(preparation: &NativeToolPreparation) -> bool {
    if preparation.call.native_name.as_deref() != Some("exec_command") {
        return false;
    }
    #[cfg(windows)]
    if preparation.call.arguments["sandboxExecutor"] == super::native::windows_sandbox::EXECUTOR {
        return true;
    }
    #[cfg(target_os = "macos")]
    if preparation.call.arguments["sandboxExecutor"] == super::native::mac_sandbox::EXECUTOR {
        return true;
    }
    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    if preparation.call.arguments["sandboxExecutor"]
        == super::native::MAC_SANDBOX_ACCEPTANCE_EXECUTOR
    {
        return true;
    }
    is_restricted_sudo(preparation)
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct NativeToolArtifact {
    pub(crate) artifact_id: String,
    pub(crate) kind: String,
    pub(crate) title: String,
    pub(crate) size_bytes: Option<u64>,
    pub(crate) media_type: Option<String>,
    pub(crate) sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct NativeToolResult {
    pub(crate) call_id: String,
    pub(crate) native_name: String,
    pub(crate) target_id: String,
    pub(crate) effect: AgentSessionEffect,
    pub(crate) status: AgentToolResultStatus,
    pub(crate) summary: String,
    pub(crate) data: Option<Value>,
    pub(crate) duration_ms: Option<u64>,
    pub(crate) evidence_refs: Vec<String>,
    pub(crate) artifacts: Vec<NativeToolArtifact>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ManagedSudoBlockReason {
    RootAccountPolicy,
    ManagedByOtherProfile(String),
    RunnerNotEnabled,
    NoConfiguredOperations,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ManagedSudoRuntimeState {
    None,
    Active(Vec<crate::sudo_policy::SudoOperation>),
    Blocked(ManagedSudoBlockReason),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RemoteSandboxRuntimeState {
    None,
    Active(crate::remote_sandbox::Mode),
    PolicyChanged,
}

pub(crate) trait NativeToolRuntime: Send + Sync {
    fn configured_sudo_operations(
        &self,
        _target: &AgentSessionTarget,
    ) -> Vec<crate::sudo_policy::SudoOperation> {
        Vec::new()
    }

    fn is_managed_sudo_target(&self, _target: &AgentSessionTarget) -> bool {
        false
    }

    fn managed_sudo_state(&self, target: &AgentSessionTarget) -> ManagedSudoRuntimeState {
        let operations = self.configured_sudo_operations(target);
        if !operations.is_empty() {
            ManagedSudoRuntimeState::Active(operations)
        } else if self.is_managed_sudo_target(target) {
            ManagedSudoRuntimeState::Blocked(ManagedSudoBlockReason::Unavailable)
        } else {
            ManagedSudoRuntimeState::None
        }
    }

    fn remote_sandbox_state(&self, _target: &AgentSessionTarget) -> RemoteSandboxRuntimeState {
        RemoteSandboxRuntimeState::None
    }

    fn agent_sandbox_enabled(&self) -> bool {
        true
    }

    fn has_enabled_mcp_servers(&self, _target: &AgentSessionTarget) -> bool {
        true
    }

    fn mcp_catalog_context(&self, _target: &AgentSessionTarget) -> Option<String> {
        None
    }

    fn project_rules_context(&self, _target: &AgentSessionTarget) -> Option<String> {
        None
    }

    fn host_memory_context(&self, _target: &AgentSessionTarget) -> Option<String> {
        None
    }

    fn user_memory_context(&self) -> Option<String> {
        None
    }

    fn terminal_execution_capabilities(
        &self,
        _transport_session_id: &str,
    ) -> Result<Option<crate::terminal_broker::TerminalExecutionCapabilities>, String> {
        Ok(None)
    }

    fn terminal_interactive_tools_enabled(&self, _remote_target: bool) -> bool {
        false
    }

    fn vim_bridge_available(&self, _terminal_id: &str) -> bool {
        false
    }

    fn preferred_ui_locale(&self) -> Option<String> {
        None
    }

    fn list_file_references(
        &self,
        request: super::file_references::FileReferenceRequest,
    ) -> super::file_references::FileReferenceList {
        super::file_references::read_local(request)
    }

    fn read_skills(
        &self,
        request: super::skill_runtime::SkillReadRequest,
    ) -> super::skill_runtime::SkillReadResult {
        super::skill_runtime::read_local(request)
    }

    fn prepare(&self, request: NativeToolRequest) -> Result<NativeToolPreparation, String>;

    fn prepare_with_approved_call(
        &self,
        request: NativeToolRequest,
        _approved_call: Option<&RecordedToolCall>,
    ) -> Result<NativeToolPreparation, String> {
        self.prepare(request)
    }

    fn execute(
        &self,
        token: &str,
        approved: bool,
        cancellation: CancellationToken,
    ) -> Result<NativeToolResult, String>;

    fn execute_with_runner_journal(
        &self,
        token: &str,
        approved: bool,
        cancellation: CancellationToken,
        journal: Option<RunnerDispatchJournal>,
    ) -> Result<NativeToolResult, String> {
        if journal.is_some() {
            return Err("The native tool adapter cannot journal restricted runner dispatch".into());
        }
        self.execute(token, approved, cancellation)
    }

    fn abandon(&self, token: &str);

    fn cancel_task(&self, _task_id: &str) -> Result<(), String> {
        Ok(())
    }
}

pub(crate) const CHILD_MANAGEMENT_TOOL_NAMES: &[&str] = &[
    "send_child_input",
    "retry_child_agent",
    "inspect_child_agent",
    "cancel_child_agent",
];

pub(crate) const FLEET_TOOL_NAMES: &[&str] = &[
    "fleet_plan",
    "fleet_start",
    "fleet_pause",
    "fleet_resume",
    "fleet_abort",
    "fleet_reconcile",
];

pub(crate) const ORCHESTRATION_TOOL_NAMES: &[&str] = &[
    "spawn_one_shot_agent",
    "spawn_continuable_agent",
    "send_child_input",
    "retry_child_agent",
    "inspect_child_agent",
    "cancel_child_agent",
    "fleet_plan",
    "fleet_start",
    "fleet_pause",
    "fleet_resume",
    "fleet_abort",
    "fleet_reconcile",
];

pub(crate) fn is_orchestration_tool(name: &str) -> bool {
    ORCHESTRATION_TOOL_NAMES.contains(&name)
}

fn is_session_tool(name: &str) -> bool {
    name == "update_plan"
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdatePlanArguments {
    #[serde(default)]
    plan_version: Option<u64>,
    #[serde(default)]
    explanation: Option<String>,
    steps: Vec<AgentPlanStep>,
}

fn parse_update_plan_arguments(
    mut value: Value,
    events: &[super::AgentSessionEvent],
) -> Result<(u64, UpdatePlanArguments), String> {
    let current_plan = super::projection::derive_task(events).plan;
    if let Some(steps) = value.get_mut("steps").and_then(Value::as_array_mut) {
        for (index, step) in steps.iter_mut().enumerate() {
            let Some(step) = step.as_object_mut() else {
                continue;
            };
            if step.contains_key("title") {
                continue;
            }
            let previous = step.get("id").and_then(Value::as_str).and_then(|id| {
                current_plan
                    .as_ref()?
                    .steps
                    .iter()
                    .find(|step| step.id == id)
            });
            let Some(previous) = previous else {
                return Err(format!(
                    "Invalid update_plan arguments: steps[{index}].title is required for a new step. Send the complete steps list with id, title and status; title may be omitted only for an id in the current committed plan."
                ));
            };
            step.insert("title".into(), Value::String(previous.title.clone()));
        }
    }
    let arguments: UpdatePlanArguments = serde_json::from_value(value)
        .map_err(|error| format!("Invalid update_plan arguments: {error}"))?;
    let next_version = events
        .iter()
        .rev()
        .find_map(|event| match &event.payload {
            AgentSessionEventPayload::TaskPlan { version, .. } => Some(*version),
            _ => None,
        })
        .unwrap_or(0)
        .saturating_add(1);
    if arguments
        .plan_version
        .is_some_and(|version| version != next_version)
    {
        return Err(format!("update_plan version must be {}", next_version));
    }
    if arguments
        .explanation
        .as_deref()
        .is_some_and(|value| value.trim().is_empty() || value.len() > 4_096)
    {
        return Err("update_plan explanation is outside bounds".into());
    }
    super::session::validate_task_plan(next_version, &arguments.steps)
        .map_err(|error| format!("Invalid update_plan arguments: {error}"))?;
    Ok((next_version, arguments))
}

fn check_same_step_completion_after_tool_failure(
    events: &[super::AgentSessionEvent],
    turn_id: &str,
    step_id: &str,
    next_steps: &[AgentPlanStep],
) -> Result<(), String> {
    let failed_tool = events.iter().rev().find_map(|event| {
        if event.turn_id.as_deref() != Some(turn_id) || event.step_id.as_deref() != Some(step_id) {
            return None;
        }
        match &event.payload {
            AgentSessionEventPayload::ToolResult { name, status, .. }
                if name != "update_plan" && *status != AgentToolResultStatus::Completed =>
            {
                Some((name.as_str(), *status))
            }
            _ => None,
        }
    });
    let Some((tool_name, status)) = failed_tool else {
        return Ok(());
    };
    let current_plan = super::projection::derive_task(events).plan;
    let newly_completed = next_steps.iter().any(|step| {
        step.status == super::AgentPlanStepStatus::Completed
            && !current_plan.as_ref().is_some_and(|plan| {
                plan.steps.iter().any(|previous| {
                    previous.id == step.id
                        && previous.status == super::AgentPlanStepStatus::Completed
                })
            })
    });
    if newly_completed {
        return Err(format!(
            "Cannot mark new plan steps completed in the same step after an earlier tool call did not complete ({tool_name}: {status:?}). Inspect the tool result in the next step before updating the task plan."
        ));
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub(crate) struct OrchestrationToolRequest {
    pub(crate) parent_session_id: String,
    pub(crate) turn_id: String,
    pub(crate) step_id: String,
    pub(crate) call: ModelToolCall,
}

#[derive(Debug, Clone)]
pub(crate) struct OrchestrationToolResult {
    pub(crate) status: AgentToolResultStatus,
    pub(crate) summary: String,
    pub(crate) data: Option<Value>,
    pub(crate) evidence_refs: Vec<String>,
    /// Spawn/continue settlement may atomically commit the parent tool result
    /// with the subagent settlement event inside the Session Store.
    pub(crate) result_committed: bool,
}

#[async_trait]
pub(crate) trait OrchestrationToolRuntime: Send + Sync {
    async fn execute(
        &self,
        request: OrchestrationToolRequest,
        cancellation: CancellationToken,
    ) -> Result<OrchestrationToolResult, String>;
}

#[derive(Clone, Default)]
pub(crate) struct OrchestrationToolRuntimeSlot {
    inner: Arc<Mutex<Option<Weak<dyn OrchestrationToolRuntime>>>>,
}

impl OrchestrationToolRuntimeSlot {
    pub(crate) fn install(
        &self,
        runtime: &Arc<dyn OrchestrationToolRuntime>,
    ) -> Result<(), String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "Orchestration tool runtime slot is unavailable".to_string())?;
        *inner = Some(Arc::downgrade(runtime));
        Ok(())
    }

    fn runtime(&self) -> Result<Arc<dyn OrchestrationToolRuntime>, String> {
        self.inner
            .lock()
            .map_err(|_| "Orchestration tool runtime slot is unavailable".to_string())?
            .as_ref()
            .and_then(Weak::upgrade)
            .ok_or_else(|| "Subagent orchestration runtime is not configured".to_string())
    }
}

#[derive(Clone, Default)]
pub(crate) struct NativeToolRuntimeSlot {
    inner: Arc<Mutex<Option<Arc<dyn NativeToolRuntime>>>>,
}

impl NativeToolRuntimeSlot {
    pub(crate) fn install(&self, native: Arc<dyn NativeToolRuntime>) -> Result<(), String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "Native tool runtime slot is unavailable".to_string())?;
        if inner.is_none() {
            *inner = Some(native);
        }
        Ok(())
    }

    fn runtime(&self) -> Result<Arc<dyn NativeToolRuntime>, String> {
        self.inner
            .lock()
            .map_err(|_| "Native tool runtime slot is unavailable".to_string())?
            .clone()
            .ok_or_else(|| "Agent Runtime native tool adapter is not configured".to_string())
    }
}

impl NativeToolRuntime for NativeToolRuntimeSlot {
    fn execute_with_runner_journal(
        &self,
        token: &str,
        approved: bool,
        cancellation: CancellationToken,
        journal: Option<RunnerDispatchJournal>,
    ) -> Result<NativeToolResult, String> {
        self.runtime()?
            .execute_with_runner_journal(token, approved, cancellation, journal)
    }
    fn configured_sudo_operations(
        &self,
        target: &AgentSessionTarget,
    ) -> Vec<crate::sudo_policy::SudoOperation> {
        self.runtime()
            .map(|runtime| runtime.configured_sudo_operations(target))
            .unwrap_or_default()
    }

    fn is_managed_sudo_target(&self, target: &AgentSessionTarget) -> bool {
        self.runtime()
            .is_ok_and(|runtime| runtime.is_managed_sudo_target(target))
    }

    fn managed_sudo_state(&self, target: &AgentSessionTarget) -> ManagedSudoRuntimeState {
        self.runtime()
            .map(|runtime| runtime.managed_sudo_state(target))
            .unwrap_or(ManagedSudoRuntimeState::None)
    }

    fn remote_sandbox_state(&self, target: &AgentSessionTarget) -> RemoteSandboxRuntimeState {
        self.runtime()
            .map(|runtime| runtime.remote_sandbox_state(target))
            .unwrap_or(RemoteSandboxRuntimeState::None)
    }

    fn agent_sandbox_enabled(&self) -> bool {
        self.runtime()
            .map(|runtime| runtime.agent_sandbox_enabled())
            .unwrap_or(true)
    }

    fn has_enabled_mcp_servers(&self, target: &AgentSessionTarget) -> bool {
        self.runtime()
            .map(|runtime| runtime.has_enabled_mcp_servers(target))
            .unwrap_or(true)
    }

    fn mcp_catalog_context(&self, target: &AgentSessionTarget) -> Option<String> {
        self.runtime()
            .ok()
            .and_then(|runtime| runtime.mcp_catalog_context(target))
    }

    fn project_rules_context(&self, target: &AgentSessionTarget) -> Option<String> {
        self.runtime()
            .ok()
            .and_then(|runtime| runtime.project_rules_context(target))
    }

    fn host_memory_context(&self, target: &AgentSessionTarget) -> Option<String> {
        self.runtime()
            .ok()
            .and_then(|runtime| runtime.host_memory_context(target))
    }

    fn user_memory_context(&self) -> Option<String> {
        self.runtime()
            .ok()
            .and_then(|runtime| runtime.user_memory_context())
    }

    fn terminal_execution_capabilities(
        &self,
        transport_session_id: &str,
    ) -> Result<Option<crate::terminal_broker::TerminalExecutionCapabilities>, String> {
        self.runtime()?
            .terminal_execution_capabilities(transport_session_id)
    }

    fn terminal_interactive_tools_enabled(&self, remote_target: bool) -> bool {
        self.runtime()
            .is_ok_and(|runtime| runtime.terminal_interactive_tools_enabled(remote_target))
    }

    fn vim_bridge_available(&self, terminal_id: &str) -> bool {
        self.runtime()
            .is_ok_and(|runtime| runtime.vim_bridge_available(terminal_id))
    }

    fn preferred_ui_locale(&self) -> Option<String> {
        self.runtime()
            .ok()
            .and_then(|runtime| runtime.preferred_ui_locale())
    }

    fn list_file_references(
        &self,
        request: super::file_references::FileReferenceRequest,
    ) -> super::file_references::FileReferenceList {
        match self.runtime() {
            Ok(runtime) => runtime.list_file_references(request),
            Err(_) => super::file_references::read_local(request),
        }
    }

    fn read_skills(
        &self,
        request: super::skill_runtime::SkillReadRequest,
    ) -> super::skill_runtime::SkillReadResult {
        match self.runtime() {
            Ok(runtime) => runtime.read_skills(request),
            Err(_) => super::skill_runtime::read_local(request),
        }
    }

    fn prepare(&self, request: NativeToolRequest) -> Result<NativeToolPreparation, String> {
        self.runtime()?.prepare(request)
    }

    fn prepare_with_approved_call(
        &self,
        request: NativeToolRequest,
        approved_call: Option<&RecordedToolCall>,
    ) -> Result<NativeToolPreparation, String> {
        self.runtime()?
            .prepare_with_approved_call(request, approved_call)
    }

    fn execute(
        &self,
        token: &str,
        approved: bool,
        cancellation: CancellationToken,
    ) -> Result<NativeToolResult, String> {
        self.runtime()?.execute(token, approved, cancellation)
    }

    fn abandon(&self, token: &str) {
        if let Ok(runtime) = self.runtime() {
            runtime.abandon(token);
        }
    }

    fn cancel_task(&self, task_id: &str) -> Result<(), String> {
        self.runtime()?.cancel_task(task_id)
    }
}

pub(crate) const MAX_APPROVAL_REJECTION_REASON_BYTES: usize = 2048;

pub(crate) fn format_approval_rejection_reason(reason: Option<&str>) -> Result<String, String> {
    let Some(trimmed) = reason.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok("Native approval was rejected".to_string());
    };
    if trimmed.len() > MAX_APPROVAL_REJECTION_REASON_BYTES {
        return Err("Approval rejection reason exceeds 2048 bytes".into());
    }
    Ok(format!("Native approval was rejected: {trimmed}"))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentToolDecisionInput {
    pub(crate) session_id: String,
    pub(crate) turn_id: String,
    pub(crate) step_id: String,
    pub(crate) request_id: String,
    pub(crate) call_id: String,
    pub(crate) approval_id: String,
    #[serde(default)]
    pub(crate) reason: Option<String>,
    #[serde(default)]
    pub(crate) allow_for_session: Option<bool>,
    #[serde(default)]
    pub(crate) allow_for_host: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PersistentHostAllowRule {
    pub(crate) profile_id: String,
    pub(crate) rule_kind: &'static str,
    pub(crate) rule_key: String,
    pub(crate) executable: Option<String>,
    pub(crate) subcommand: Option<String>,
    pub(crate) tool_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum SessionAllowRule {
    CommandPrefix {
        target_id: String,
        executable: String,
        subcommand: Option<String>,
    },
    Tool {
        target_id: String,
        tool_name: String,
    },
}

fn tokenize_simple_command(command: &str) -> Option<Vec<String>> {
    let trimmed = command.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return None;
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let mut chars = trimmed.chars().peekable();
    while let Some(ch) = chars.next() {
        match quote {
            Some('\'') => {
                if ch == '\'' {
                    quote = None;
                } else {
                    current.push(ch);
                }
            }
            Some('"') => match ch {
                '"' => quote = None,
                '\\' => {
                    let next = chars.next()?;
                    if matches!(next, '$' | '`' | '\n' | '\r') {
                        return None;
                    }
                    current.push(next);
                }
                '$' | '`' => return None,
                _ => current.push(ch),
            },
            None => match ch {
                '\'' | '"' => {
                    quote = Some(ch);
                    in_token = true;
                }
                '\\' => {
                    let next = chars.next()?;
                    if next.is_control() {
                        return None;
                    }
                    current.push(next);
                    in_token = true;
                }
                ';' | '|' | '&' | '>' | '<' | '`' | '$' | '(' | ')' | '{' | '}' | '#' | '~' => {
                    return None;
                }
                c if c.is_ascii_whitespace() => {
                    if in_token {
                        tokens.push(std::mem::take(&mut current));
                        in_token = false;
                    }
                }
                _ => {
                    current.push(ch);
                    in_token = true;
                }
            },
            Some(_) => return None,
        }
    }
    if quote.is_some() {
        return None;
    }
    if in_token {
        tokens.push(current);
    }
    (!tokens.is_empty()).then_some(tokens)
}

fn arguments_contain_sensitive_path(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    for key in ["path", "sourcePath", "destinationPath", "cwd"] {
        if obj
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(super::native::path_is_sensitive_native)
        {
            return true;
        }
    }
    if let Some(preconditions) = obj.get("preconditions").and_then(Value::as_array) {
        if preconditions.iter().any(|item| {
            item.get("path")
                .and_then(Value::as_str)
                .is_some_and(super::native::path_is_sensitive_native)
        }) {
            return true;
        }
    }
    false
}

pub(crate) fn derive_session_allow_rule(
    request: &NativeToolRequest,
    preparation: &NativeToolPreparation,
) -> Option<SessionAllowRule> {
    if request.permission_mode == super::AgentSessionPermissionMode::Plan
        || preparation.call.effect == Some(AgentSessionEffect::Destructive)
        || preparation.prompt.contains("Sensitive paths:")
        || arguments_contain_sensitive_path(&request.model_call.arguments)
        || arguments_contain_sensitive_path(&preparation.call.arguments)
    {
        return None;
    }
    let tool_name = preparation
        .call
        .native_name
        .as_deref()
        .unwrap_or(&request.model_call.name);
    let target_id = request.target.target_id.clone();

    if matches!(
        tool_name,
        "exec_command" | "terminal_execute" | "run_terminal_command"
    ) {
        let args = &request.model_call.arguments;
        if args.get("elevated").and_then(Value::as_bool) == Some(true)
            || args.get("background").and_then(Value::as_bool) == Some(true)
            || args.get("sudoOperationId").is_some()
        {
            return None;
        }
        let command = args.get("command").and_then(Value::as_str)?;
        let tokens = tokenize_simple_command(command)?;
        if tokens.iter().skip(1).any(|arg| {
            arg.split(['/', '\\']).any(|part| part == "..")
                || super::native::path_is_sensitive_native(arg)
        }) {
            return None;
        }
        let raw_exe = tokens.first()?;
        let exe = std::path::Path::new(raw_exe)
            .file_name()?
            .to_str()?
            .to_ascii_lowercase();
        const BLOCKED_EXECUTABLES: &[&str] = &[
            "sh",
            "bash",
            "zsh",
            "fish",
            "dash",
            "ash",
            "ksh",
            "csh",
            "tcsh",
            "cmd",
            "cmd.exe",
            "powershell",
            "pwsh",
            "python",
            "python3",
            "node",
            "deno",
            "bun",
            "ruby",
            "perl",
            "php",
            "lua",
            "awk",
            "sed",
            "xargs",
            "env",
            "sudo",
            "su",
            "doas",
            "pkexec",
            "runuser",
            "rm",
            "rmdir",
            "mv",
            "dd",
            "mkfs",
            "wipefs",
            "chmod",
            "chown",
            "chgrp",
            "kill",
            "killall",
            "pkill",
            "shutdown",
            "reboot",
            "halt",
            "curl",
            "wget",
            "nc",
            "ncat",
            "ssh",
            "scp",
            "rsync",
        ];
        if exe.is_empty() || BLOCKED_EXECUTABLES.contains(&exe.as_str()) {
            return None;
        }
        const SUBCOMMAND_CLIS: &[&str] = &[
            "git",
            "cargo",
            "npm",
            "pnpm",
            "yarn",
            "docker",
            "kubectl",
            "systemctl",
            "journalctl",
            "brew",
            "apt",
            "apt-get",
            "dnf",
            "yum",
            "pacman",
            "uv",
            "pip",
            "go",
            "rustup",
            "make",
            "just",
            "gh",
            "glab",
            "terraform",
            "helm",
        ];
        const BLOCKED_SUBCOMMANDS: &[&str] = &[
            "push",
            "reset",
            "clean",
            "rebase",
            "checkout",
            "rm",
            "rmi",
            "prune",
            "delete",
            "apply",
            "destroy",
            "exec",
            "run",
            "publish",
            "install",
            "uninstall",
            "remove",
            "purge",
            "stop",
            "restart",
            "disable",
            "mask",
            "config",
            "remote",
        ];
        let subcommand = if SUBCOMMAND_CLIS.contains(&exe.as_str()) {
            let sub = tokens
                .get(1)
                .filter(|word| !word.starts_with('-'))?
                .to_ascii_lowercase();
            if BLOCKED_SUBCOMMANDS.contains(&sub.as_str()) {
                return None;
            }
            Some(sub)
        } else {
            None
        };
        return Some(SessionAllowRule::CommandPrefix {
            target_id,
            executable: exe,
            subcommand,
        });
    }

    if matches!(
        tool_name,
        "read_file"
            | "list_directory"
            | "search_text"
            | "inspect_host"
            | "inspect_service"
            | "query_logs"
            | "diagnose_endpoint"
            | "probe_http"
            | "write_file"
            | "edit_file"
            | "apply_patch"
    ) {
        return Some(SessionAllowRule::Tool {
            target_id,
            tool_name: tool_name.to_string(),
        });
    }

    None
}

pub(crate) fn derive_persistent_host_allow_rule(
    database: &crate::db::Database,
    request: &NativeToolRequest,
    preparation: &NativeToolPreparation,
) -> Option<PersistentHostAllowRule> {
    if request.target.kind != "remote" {
        return None;
    }
    let profile_id = request
        .target
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let profile = database.get_profile(profile_id).ok().flatten()?;
    if let Some(host) = request.target.host.as_deref() {
        if profile.host != host {
            return None;
        }
    }
    if let Some(port) = request.target.port {
        if profile.port != port {
            return None;
        }
    }
    if let Some(username) = request.target.username.as_deref() {
        if profile.username != username {
            return None;
        }
    }

    let session_rule = derive_session_allow_rule(request, preparation)?;
    match session_rule {
        SessionAllowRule::CommandPrefix {
            executable,
            subcommand,
            ..
        } => {
            let rule_key = match subcommand.as_deref() {
                Some(sub) => format!("{executable} {sub}"),
                None => executable.clone(),
            };
            Some(PersistentHostAllowRule {
                profile_id: profile.id,
                rule_kind: "commandPrefix",
                rule_key,
                executable: Some(executable),
                subcommand,
                tool_name: None,
            })
        }
        SessionAllowRule::Tool { tool_name, .. } => {
            if matches!(
                tool_name.as_str(),
                "read_file"
                    | "list_directory"
                    | "search_text"
                    | "inspect_host"
                    | "inspect_service"
                    | "query_logs"
                    | "diagnose_endpoint"
                    | "probe_http"
            ) {
                Some(PersistentHostAllowRule {
                    profile_id: profile.id,
                    rule_kind: "tool",
                    rule_key: tool_name.clone(),
                    executable: None,
                    subcommand: None,
                    tool_name: Some(tool_name),
                })
            } else {
                None
            }
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AgentToolDecision {
    Approve,
    Reject,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AgentToolDecisionSettlement {
    Resolved,
    Expired,
}

impl AgentToolDecisionSettlement {
    pub(crate) fn acknowledge(self) -> Result<(), String> {
        match self {
            Self::Resolved => Ok(()),
            Self::Expired => Err("Approval expired".into()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ToolPipelineSettlement {
    Completed,
    Waiting,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingStatus {
    Requested,
    Authorized,
    Executing,
    Cancelled,
}

#[derive(Clone)]
struct PendingTool {
    _lease: Arc<PreparedLease>,
    request: NativeToolRequest,
    preparation: NativeToolPreparation,
    approval_id: String,
    remaining_calls: Vec<ModelToolCall>,
    status: PendingStatus,
}

struct PendingExecutionGuard<'a> {
    pipeline: &'a AgentToolPipeline,
    key: String,
    token: String,
}

impl Drop for PendingExecutionGuard<'_> {
    fn drop(&mut self) {
        self.pipeline.native.abandon(&self.token);
        if let Ok(mut pending) = self.pipeline.pending.lock() {
            // A failed durable write must leave a pre-dispatch decision or
            // recovered authorization retryable. Never retain an approval after dispatch or a result.
            let restore_status = pending.get(&self.key).and_then(|record| {
                self.pipeline
                    .sessions
                    .read_events(&record.request.session_id, |events| {
                        let scoped = || {
                            events.iter().filter(|event| {
                                event.turn_id.as_deref() == Some(&record.request.turn_id)
                                    && event.step_id.as_deref() == Some(&record.request.step_id)
                            })
                        };
                        let terminal = scoped().any(|event| {
                            matches!(&event.payload,
                        AgentSessionEventPayload::ToolExecution { call_id, .. }
                        | AgentSessionEventPayload::ToolResult { call_id, .. }
                        if call_id == &record.request.model_call.call_id)
                        });
                        if terminal {
                            return None;
                        }
                        match scoped().rev().find_map(|event| match &event.payload {
                            AgentSessionEventPayload::ToolApproval {
                                call_id, status, ..
                            } if call_id == &record.request.model_call.call_id => Some(*status),
                            _ => None,
                        }) {
                            Some(AgentToolApprovalStatus::Requested) => {
                                Some(PendingStatus::Requested)
                            }
                            Some(AgentToolApprovalStatus::Approved) => {
                                Some(PendingStatus::Authorized)
                            }
                            _ => None,
                        }
                    })
                    .ok()
                    .flatten()
            });
            if let Some(status) = restore_status {
                if let Some(record) = pending.get_mut(&self.key) {
                    record.status = status;
                }
            } else {
                pending.remove(&self.key);
            }
        }
        self.pipeline.changed.notify_waiters();
    }
}

#[cfg(test)]
type QuestionLeasePause = Arc<Mutex<Option<(Arc<Notify>, Arc<Notify>)>>>;

#[derive(Clone)]
pub(super) struct WeakTurnCleanupHandle {
    ephemeral_terminal_results: Weak<Mutex<EphemeralTerminalResultStore>>,
    session_allowlist: Weak<Mutex<HashMap<String, std::collections::HashSet<SessionAllowRule>>>>,
}

impl WeakTurnCleanupHandle {
    pub(super) fn clear_ephemeral_terminal_results(&self, session_id: &str) {
        if let Some(store) = self.ephemeral_terminal_results.upgrade() {
            if let Ok(mut results) = store.lock() {
                results.clear_session(session_id);
            }
        }
    }

    pub(super) fn clear_session_allowlist(&self, session_id: &str) {
        if let Some(allowlist) = self.session_allowlist.upgrade() {
            if let Ok(mut guard) = allowlist.lock() {
                guard.remove(session_id);
            }
        }
    }
}

#[derive(Clone)]
pub(crate) struct AgentToolPipeline {
    pub(crate) skills: super::skill_runtime::SkillRuntime,
    #[cfg(test)]
    pub(super) question_lease_pause: QuestionLeasePause,
    pub(super) agents: super::AgentRegistry,
    question_gates: Arc<Mutex<HashMap<String, Weak<Mutex<()>>>>>,
    pub(super) native_engine: Arc<super::NativeToolEngine>,
    pub(super) sessions: AgentSessionStore,
    hooks: AgentHookBus,
    native: Arc<dyn NativeToolRuntime>,
    artifacts: AgentArtifactStore,
    orchestration: OrchestrationToolRuntimeSlot,
    app_inspector: super::app_actions::AppWorkspaceInspectorSlot,
    app_session_coordinator: super::app_actions::AppSessionCoordinatorSlot,
    memory_db: Arc<Mutex<Option<crate::db::Database>>>,
    pending: Arc<Mutex<HashMap<String, PendingTool>>>,
    changed: Arc<Notify>,
    parallel_limit: Arc<std::sync::atomic::AtomicUsize>,
    ephemeral_terminal_results: Arc<Mutex<EphemeralTerminalResultStore>>,
    session_allowlist: Arc<Mutex<HashMap<String, std::collections::HashSet<SessionAllowRule>>>>,
    #[cfg(test)]
    failure_observed: Arc<Notify>,
}

impl AgentToolPipeline {
    pub(crate) fn new(
        agents: super::AgentRegistry,
        sessions: AgentSessionStore,
        hooks: AgentHookBus,
        native: Arc<dyn NativeToolRuntime>,
        artifacts: AgentArtifactStore,
        orchestration: OrchestrationToolRuntimeSlot,
        native_engine: Arc<super::NativeToolEngine>,
    ) -> Self {
        Self {
            skills: super::skill_runtime::SkillRuntime::new(sessions.clone(), native.clone()),
            #[cfg(test)]
            question_lease_pause: Arc::new(Mutex::new(None)),
            agents,
            question_gates: Default::default(),
            native_engine,
            sessions,
            hooks,
            native,
            artifacts,
            orchestration,
            app_inspector: super::app_actions::AppWorkspaceInspectorSlot::default(),
            app_session_coordinator: super::app_actions::AppSessionCoordinatorSlot::default(),
            memory_db: Arc::new(Mutex::new(None)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            changed: Arc::new(Notify::new()),
            parallel_limit: Arc::new(std::sync::atomic::AtomicUsize::new(
                DEFAULT_PARALLEL_TOOL_CALLS,
            )),
            ephemeral_terminal_results: Arc::new(Mutex::new(
                EphemeralTerminalResultStore::default(),
            )),
            session_allowlist: Arc::new(Mutex::new(HashMap::new())),
            #[cfg(test)]
            failure_observed: Arc::new(Notify::new()),
        }
    }

    pub(crate) fn allow_rule_for_session(&self, session_id: &str, rule: SessionAllowRule) {
        if let Ok(mut guard) = self.session_allowlist.lock() {
            guard
                .entry(session_id.to_string())
                .or_default()
                .insert(rule);
        }
    }

    pub(crate) fn is_rule_allowed_for_session(
        &self,
        session_id: &str,
        rule: &SessionAllowRule,
    ) -> bool {
        self.session_allowlist
            .lock()
            .ok()
            .and_then(|guard| guard.get(session_id).map(|rules| rules.contains(rule)))
            .unwrap_or(false)
    }

    pub(crate) fn clear_session_allowlist(&self, session_id: &str) {
        if let Ok(mut guard) = self.session_allowlist.lock() {
            guard.remove(session_id);
        }
    }

    pub(crate) fn configure_app_inspector(
        &self,
        inspector: Arc<dyn super::app_actions::AppWorkspaceInspector>,
    ) -> Result<(), String> {
        self.app_inspector.install(inspector)
    }

    pub(crate) fn configure_app_session_coordinator(
        &self,
        coordinator: Arc<dyn super::app_actions::AppSessionCoordinator>,
    ) -> Result<(), String> {
        self.app_session_coordinator.install(coordinator)
    }

    pub(crate) fn configure_memory_database(
        &self,
        database: crate::db::Database,
    ) -> Result<(), String> {
        let mut guard = self
            .memory_db
            .lock()
            .map_err(|_| "Agent memory database lock unavailable".to_string())?;
        *guard = Some(database);
        Ok(())
    }

    fn memory_database(&self) -> Option<crate::db::Database> {
        self.memory_db.lock().ok().and_then(|guard| guard.clone())
    }

    pub(crate) fn index_completed_turn_digest(&self, session_id: &str, turn_id: &str) {
        let Some(database) = self.memory_database() else {
            return;
        };
        let Ok(snapshot) = self.sessions.snapshot(session_id) else {
            return;
        };
        let header = snapshot.header;
        let _ = self.sessions.read_events(session_id, |events| {
            if let Err(error) =
                super::memory::index_completed_turn_digest(&database, &header, turn_id, events)
            {
                log::warn!("Failed to index completed turn digest for {session_id}: {error}");
            }
        });
    }

    pub(super) fn question_gate(&self, session_id: &str) -> Result<Arc<Mutex<()>>, String> {
        let mut gates = self
            .question_gates
            .lock()
            .map_err(|_| "question gate unavailable")?;
        if let Some(gate) = gates.get(session_id).and_then(Weak::upgrade) {
            return Ok(gate);
        }
        gates.retain(|_, gate| gate.strong_count() != 0);
        let gate = Arc::new(Mutex::new(()));
        gates.insert(session_id.into(), Arc::downgrade(&gate));
        Ok(gate)
    }

    #[cfg(test)]
    pub(crate) async fn wait_for_scheduler_failure(&self) {
        self.failure_observed.notified().await;
    }

    pub(crate) fn configure_parallelism(&self, value: Option<&str>) -> Result<(), String> {
        let limit = match value {
            None => DEFAULT_PARALLEL_TOOL_CALLS,
            Some(value) if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) => value
                .parse::<usize>()
                .map_err(|_| "Invalid parallel tool limit")?,
            Some(_) => return Err("Invalid parallel tool limit: expected integer 1–16".into()),
        };
        if !(1..=MAX_PARALLEL_TOOL_CALLS).contains(&limit) {
            return Err("Invalid parallel tool limit: expected integer 1–16".into());
        }
        self.parallel_limit
            .store(limit, std::sync::atomic::Ordering::Release);
        Ok(())
    }

    pub(crate) fn store_replay_artifact(
        &self,
        session_id: &str,
        replay: &crate::llm::replay::ReplayEnvelopeV5,
    ) -> Result<super::AgentStoredReplay, String> {
        self.artifacts
            .store_replay(session_id, replay)
            .map(super::AgentStoredReplay::artifact)
    }

    pub(crate) fn terminal_interactive_tools_enabled(
        &self,
        target: Option<&super::AgentSessionTarget>,
    ) -> bool {
        if target.is_some_and(|target| {
            target.target_id == super::prompt::WORKBENCH_ASK_TARGET_ID
                || target.session_id.starts_with("direct-")
        }) {
            return false;
        }
        self.native.terminal_interactive_tools_enabled(
            target.is_some_and(|target| target.kind == "remote"),
        )
    }

    pub(crate) fn vim_bridge_available(&self, target: Option<&AgentSessionTarget>) -> bool {
        target.is_some_and(|target| {
            target.kind == "remote"
                && !target.session_id.starts_with("direct-")
                && self.native.vim_bridge_available(&target.session_id)
        })
    }

    fn bound_terminal_capabilities(
        &self,
        header: &super::AgentSessionHeader,
    ) -> Result<Option<crate::terminal_broker::TerminalExecutionCapabilities>, String> {
        if header.execution_surface != super::AgentExecutionSurface::BoundTerminal {
            return Ok(None);
        }
        let Some(target) = header.target.as_ref() else {
            return Ok(None);
        };
        let disconnected_error = || {
            super::terminal_target_unavailable(if target.kind == "remote" {
                "The frozen remote terminal is disconnected or its identity changed"
            } else {
                "The frozen local terminal is disconnected or its identity changed"
            })
        };
        match self
            .native
            .terminal_execution_capabilities(&target.session_id)
        {
            Ok(Some(state)) if !state.open => Err(disconnected_error()),
            Err(error) if error == "TERMINAL_BROKER_STALE_TRANSPORT" => Err(disconnected_error()),
            Ok(state) => Ok(state),
            Err(_) => Ok(None),
        }
    }

    pub(crate) fn ensure_bound_terminal_open(
        &self,
        header: &super::AgentSessionHeader,
    ) -> Result<(), String> {
        self.bound_terminal_capabilities(header).map(|_| ())
    }

    pub(crate) fn is_managed_sudo_target(&self, target: &AgentSessionTarget) -> bool {
        self.native.is_managed_sudo_target(target)
    }

    pub(crate) fn is_sandbox_blocked_target(&self, target: &AgentSessionTarget) -> bool {
        if target.local_sandbox_required.is_some() && !self.native.agent_sandbox_enabled() {
            return true;
        }
        matches!(
            self.native.remote_sandbox_state(target),
            RemoteSandboxRuntimeState::PolicyChanged
        )
    }

    pub(crate) fn is_terminal_recovery_observation_only(
        &self,
        header: &super::AgentSessionHeader,
    ) -> bool {
        if header.execution_surface != super::AgentExecutionSurface::BoundTerminal {
            return false;
        }
        self.sessions
            .execution_observation_only(&header.session_id)
            .unwrap_or(false)
            && self
                .bound_terminal_capabilities(header)
                .ok()
                .flatten()
                .is_some_and(|state| state.input_recovery_required)
    }

    #[cfg(test)]
    pub(crate) fn sync_terminal_execution_context(
        &self,
        header: &super::AgentSessionHeader,
        surface: &super::AgentSurfaceSnapshot,
        assembly: &mut super::prompt::ModelInputAssembly,
    ) -> Result<(), String> {
        self.sync_terminal_execution_context_for_window(header, surface, None, assembly)
    }

    pub(crate) fn has_live_parent(
        &self,
        entry: &std::sync::Arc<super::AgentEntry>,
    ) -> Result<bool, String> {
        self.agents.has_live_parent(entry)
    }

    pub(crate) fn sync_terminal_execution_context_for_window(
        &self,
        header: &super::AgentSessionHeader,
        surface: &super::AgentSurfaceSnapshot,
        context_window: Option<u64>,
        assembly: &mut super::prompt::ModelInputAssembly,
    ) -> Result<(), String> {
        super::prompt::apply_ui_locale_context(
            self.native.preferred_ui_locale().as_deref(),
            assembly,
        );
        let mut managed_sudo = false;
        let mut sandbox_blocked = false;
        if let Some(target) = &header.target {
            let sudo_state = self.native.managed_sudo_state(target);
            managed_sudo = !matches!(sudo_state, ManagedSudoRuntimeState::None);
            super::prompt::apply_managed_sudo_policy(assembly, &sudo_state);
            if !managed_sudo {
                if target.local_sandbox_required.is_some() && !self.native.agent_sandbox_enabled() {
                    sandbox_blocked = true;
                    super::prompt::apply_local_sandbox_disabled_policy(assembly);
                } else {
                    match self.native.remote_sandbox_state(target) {
                        RemoteSandboxRuntimeState::PolicyChanged => {
                            sandbox_blocked = true;
                            super::prompt::apply_remote_sandbox_policy_changed(assembly);
                        }
                        RemoteSandboxRuntimeState::Active(mode) => {
                            super::prompt::apply_remote_sandbox_policy(assembly, mode);
                        }
                        RemoteSandboxRuntimeState::None => {}
                    }
                }
            }
        }
        let state = self.bound_terminal_capabilities(header)?;
        let observation_only = self
            .sessions
            .execution_observation_only(&header.session_id)?;
        if observation_only {
            let terminal_recovery_required = header.execution_surface
                == super::AgentExecutionSurface::BoundTerminal
                && state
                    .as_ref()
                    .is_some_and(|state| state.input_recovery_required);
            assembly.tools.retain(|tool| {
                !is_observation_only_blocked_tool(&tool.name, terminal_recovery_required)
            });
            if terminal_recovery_required {
                super::prompt::strip_user_action_from_questions(&mut assembly.tools);
            }
            let terminal_note = if terminal_recovery_required {
                " The bound terminal requires reconnect before running commands, so run_terminal_command is currently unavailable."
            } else {
                ""
            };
            let mut observation_tools: Vec<&str> = [
                "read_file",
                "list_directory",
                "search_text",
                "inspect_host",
                "inspect_service",
                "query_logs",
                "diagnose_endpoint",
                "read_terminal",
                "wait_terminal",
            ]
            .into_iter()
            .filter(|name| assembly.tools.iter().any(|tool| tool.name == *name))
            .collect();
            if assembly.tools.iter().any(|tool| tool.name == "probe_http") {
                observation_tools.push("read-only GET/HEAD probe_http (without body)");
            }
            let observation_guidance = if observation_tools.is_empty() {
                "Use only the authorized observation tools supplied in this request, if any, to gather evidence."
                    .to_string()
            } else {
                format!(
                    "Use {}, or other authorized observation tools supplied in this request to gather evidence.",
                    observation_tools.join(", ")
                )
            };
            assembly.context.push(super::prompt::ModelContextInjection {
                content: format!(
                    "An earlier execution has an unknown outcome. This conversation may continue for discussion and non-mutating inspection. {observation_guidance} Mutating tools have been removed from the tool list, and writes, delegated writes, and replay of the uncertain operation remain blocked by the runtime regardless of permission mode.{terminal_note} State this read-only fallback briefly once when switching; do not repeat the locked-terminal notice on every subsequent step. Do not claim the earlier command failed, succeeded or did not run without authoritative evidence. A new user message or a reconnected terminal does not settle that outcome."
                ),
                source: super::AgentMessageSource::runtime("execution-observation-only".into()),
            });
        }
        if let Some(target) = &header.target {
            if !self.native.has_enabled_mcp_servers(target) {
                assembly.tools.retain(|tool| tool.name != "call_mcp_tool");
            } else if assembly
                .tools
                .iter()
                .any(|tool| tool.name == "call_mcp_tool")
            {
                if let Some(catalog) = self.native.mcp_catalog_context(target) {
                    assembly.context.push(super::prompt::ModelContextInjection {
                        content: catalog,
                        source: super::AgentMessageSource::mcp_catalog(),
                    });
                }
            }
            if let Some(rules) = self.native.project_rules_context(target) {
                assembly.context.push(super::prompt::ModelContextInjection {
                    content: rules,
                    source: super::AgentMessageSource::project_rules(),
                });
            }
            if let Some(memory) = self.native.host_memory_context(target) {
                assembly.context.push(super::prompt::ModelContextInjection {
                    content: memory,
                    source: super::AgentMessageSource::host_memory(),
                });
            }
        }
        let user_memory = self
            .memory_database()
            .and_then(|db| super::memory::format_user_memory_for_prompt(&db))
            .or_else(|| self.native.user_memory_context());
        if let Some(memory) = user_memory {
            assembly.context.push(super::prompt::ModelContextInjection {
                content: memory,
                source: super::AgentMessageSource::user_memory(),
            });
        }
        // Prune memory tools when no database is attached, the target is not a saved
        // remote profile (for record_host_facts), or the user disabled the toggle.
        let (allow_auto_host_facts, allow_memory_proposals, allow_history_recall) =
            if let Some(db) = self.memory_database() {
                let is_saved_remote = header.target.as_ref().is_some_and(|target| {
                    target.kind == "remote"
                        && target
                            .profile_id
                            .as_deref()
                            .is_some_and(|value| !value.trim().is_empty())
                });
                (
                    is_saved_remote && db.agent_memory_auto_host_facts_enabled().unwrap_or(true),
                    db.agent_memory_proposals_enabled().unwrap_or(true),
                    true,
                )
            } else {
                (false, false, false)
            };
        if !allow_auto_host_facts {
            assembly
                .tools
                .retain(|tool| tool.name != super::memory::RECORD_HOST_FACTS_TOOL);
        }
        if !allow_memory_proposals {
            assembly
                .tools
                .retain(|tool| tool.name != super::memory::PROPOSE_MEMORY_TOOL);
        }
        if !allow_history_recall {
            assembly
                .tools
                .retain(|tool| tool.name != super::memory::RECALL_HOST_HISTORY_TOOL);
        }
        let has_fleet = self.sessions.has_fleet(&header.session_id).unwrap_or(false);
        let has_children = self
            .sessions
            .has_child_sessions(&header.session_id)
            .unwrap_or(false);
        if !has_fleet {
            if let Some(inspector) = self.app_inspector.get() {
                if inspector
                    .list_profiles()
                    .is_ok_and(|profiles| profiles.len() < 2)
                {
                    super::prompt::prune_fleet_tools(header, assembly);
                }
            }
        }
        super::prompt::prune_idle_orchestration_tools(header, assembly, has_children, has_fleet);
        if context_window.is_some_and(super::budget::uses_compact_prompt_profile) {
            super::prompt::apply_compact_context_profile(header, assembly, has_fleet, has_children);
        }
        // Policies above may prune tools or rewrite schemas; re-render the
        // tool-dependent prompt so it matches the final request.
        super::prompt::refresh_tool_dependent_context(header, assembly);
        if header.execution_surface != super::AgentExecutionSurface::BoundTerminal {
            super::prompt::supersede_bound_terminal_execution_context(header, surface, assembly);
            return Ok(());
        }
        if !observation_only
            && state
                .as_ref()
                .is_some_and(|state| state.input_recovery_required)
        {
            return Err("TERMINAL_INPUT_RECOVERY_REQUIRED: terminal input is quarantined; reconnect and verify execution state before continuing; no automatic replay".into());
        }
        if managed_sudo || sandbox_blocked {
            return Ok(());
        }
        super::prompt::apply_terminal_execution_context(header, state.as_ref(), assembly);
        Ok(())
    }

    pub(crate) fn apply_ephemeral_terminal_results(
        &self,
        session_id: &str,
        turn_id: &str,
        request: &mut ModelRequest,
    ) -> Result<(), String> {
        self.ephemeral_terminal_results
            .lock()
            .map_err(|_| "Ephemeral terminal result registry is unavailable".to_string())?
            .apply(session_id, turn_id, request);
        Ok(())
    }

    pub(super) fn downgrade_turn_cleanup(&self) -> WeakTurnCleanupHandle {
        WeakTurnCleanupHandle {
            ephemeral_terminal_results: Arc::downgrade(&self.ephemeral_terminal_results),
            session_allowlist: Arc::downgrade(&self.session_allowlist),
        }
    }

    pub(crate) async fn maybe_micro_compact_surface(
        &self,
        session_id: &str,
        turn_id: &str,
        step_id: &str,
        budget: super::ModelSurfaceBudget,
        has_read_tool_result: bool,
    ) -> Result<bool, String> {
        let sessions = self.sessions.clone();
        let artifacts = self.artifacts.clone();
        let session_id = session_id.to_string();
        let turn_id = turn_id.to_string();
        let step_id = step_id.to_string();
        tokio::task::spawn_blocking(move || {
            super::tool_output::maybe_micro_compact_surface(
                &sessions,
                &artifacts,
                &session_id,
                &turn_id,
                &step_id,
                &budget,
                has_read_tool_result,
            )
        })
        .await
        .map_err(|error| format!("Micro-compaction task failed: {error}"))?
    }

    pub(crate) async fn bound_request_results(
        &self,
        session_id: &str,
        turn_id: &str,
        step_id: &str,
        request: ModelRequest,
        budget: super::ModelSurfaceBudget,
    ) -> Result<ModelRequest, String> {
        let sessions = self.sessions.clone();
        let artifacts = self.artifacts.clone();
        let session_id = session_id.to_string();
        let turn_id = turn_id.to_string();
        let step_id = step_id.to_string();
        tokio::task::spawn_blocking(move || {
            let mut request = request;
            super::tool_output::bound_request_results(
                &sessions,
                &artifacts,
                &session_id,
                &turn_id,
                &step_id,
                &mut request,
                &budget,
            )?;
            Ok(request)
        })
        .await
        .map_err(|error| format!("Tool output budget task failed: {error}"))?
    }

    pub(crate) async fn materialize_inherited_results(
        &self,
        session_id: &str,
        turn_id: &str,
        step_id: &str,
        inherited: super::AgentSurfaceSnapshot,
        cancellation: CancellationToken,
    ) -> Result<super::AgentSurfaceSnapshot, String> {
        let sessions = self.sessions.clone();
        let artifacts = self.artifacts.clone();
        let session_id = session_id.to_string();
        let turn_id = turn_id.to_string();
        let step_id = step_id.to_string();
        tokio::task::spawn_blocking(move || {
            super::tool_output::materialize_inherited_results(
                &sessions,
                &artifacts,
                &session_id,
                &turn_id,
                &step_id,
                &inherited,
                &cancellation,
            )?;
            Ok(inherited)
        })
        .await
        .map_err(|error| format!("Inherited tool-result transfer task failed: {error}"))?
    }

    pub(crate) fn mark_scheduler_failure(
        &self,
        entry: &AgentEntry,
        message: &str,
    ) -> Result<(), String> {
        self.mark_tool_recovery(entry, message, "toolSchedulerRecoveryRequired")
    }

    pub(crate) fn mark_ephemeral_input_failure(
        &self,
        entry: &Arc<AgentEntry>,
        message: &str,
    ) -> Result<(), String> {
        self.pause_for_execution_input(entry, message, "ephemeralInputRecoveryRequired")
    }

    pub(crate) fn mark_terminal_execution_blocked(
        &self,
        entry: &Arc<AgentEntry>,
        message: &str,
    ) -> Result<(), String> {
        self.pause_for_execution_input(entry, message, "terminalExecutionRecoveryRequired")
    }

    fn pause_for_execution_input(
        &self,
        entry: &Arc<AgentEntry>,
        message: &str,
        reason: &str,
    ) -> Result<(), String> {
        if self
            .sessions
            .snapshot(&entry.session_id)?
            .uncertain_native_effects
        {
            return self.mark_tool_recovery(entry, message, reason);
        }
        entry.set_phase(AgentLifecyclePhase::Waiting)?;
        self.sessions.pause_for_input(&entry.session_id, message)?;
        entry.set_scope(None)?;
        entry.set_phase(AgentLifecyclePhase::Idle)
    }

    fn mark_tool_recovery(
        &self,
        entry: &AgentEntry,
        message: &str,
        reason: &str,
    ) -> Result<(), String> {
        let scope = entry.scope()?;
        let mut payloads = Vec::new();
        if let Some(scope) = &scope {
            if let Some(step_id) = &scope.step_id {
                payloads.push(AgentScopedPayload {
                    turn_id: Some(scope.turn_id.clone()),
                    step_id: Some(step_id.clone()),
                    payload: AgentSessionEventPayload::StepEnd {
                        reason: reason.into(),
                    },
                });
            }
        }
        payloads.extend([
            AgentScopedPayload {
                turn_id: None,
                step_id: None,
                payload: AgentSessionEventPayload::TaskState {
                    status: "waiting".into(),
                    phase: Some("reconciliation".into()),
                    progress: None,
                    fleet: None,
                    recovery: Some(AgentRecoveryState {
                        status: AgentRecoveryStatus::Required,
                        summary: Some(message.into()),
                    }),
                },
            },
            AgentScopedPayload {
                turn_id: None,
                step_id: None,
                payload: AgentSessionEventPayload::AgentStatus {
                    status: AgentSessionStatus::Waiting,
                    reason: Some(reason.into()),
                },
            },
        ]);
        // Memory remains blocked even if the store cannot append the recovery notice.
        entry.set_phase(AgentLifecyclePhase::Waiting)?;
        self.sessions.append_batch(&entry.session_id, payloads)?;
        if let Some(scope) = scope {
            entry.set_scope(Some(AgentActiveScope {
                turn_id: scope.turn_id,
                step_id: None,
            }))?;
        }
        Ok(())
    }

    pub(crate) async fn process_model_calls(
        &self,
        entry: &Arc<AgentEntry>,
        turn_id: &str,
        step_id: &str,
        request_id: &str,
        calls: Vec<ModelToolCall>,
    ) -> Result<ToolPipelineSettlement, String> {
        let snapshot = self.sessions.snapshot(&entry.session_id)?;
        let target = snapshot.header.target.clone().ok_or_else(|| {
            "nativeToolTargetMissing: Session has no frozen tool target".to_string()
        })?;
        let permission_mode = snapshot.header.permission_mode.ok_or_else(|| {
            "nativePermissionMissing: Session has no Rust permission mode".to_string()
        })?;
        let scratch_target = self
            .sessions
            .scratch_ownership_target(&entry.session_id, &target)?;
        let request_for = |model_call: ModelToolCall| NativeToolRequest {
            session_id: entry.session_id.clone(),
            task_id: snapshot.header.task_id.clone(),
            goal: snapshot.header.goal.clone(),
            success_criteria: snapshot.header.success_criteria.clone(),
            turn_id: turn_id.into(),
            step_id: step_id.into(),
            request_id: request_id.into(),
            model_call,
            target: target.clone(),
            scratch_target: scratch_target.clone(),
            permission_mode,
            execution_surface: snapshot.header.execution_surface,
        };
        let limit = self
            .parallel_limit
            .load(std::sync::atomic::Ordering::Acquire);
        let mut next = 0;
        let mut committed = 0;
        let mut ready = std::collections::BTreeMap::new();
        let mut running = futures_util::stream::FuturesUnordered::new();
        let mut draining_barrier = false;
        let mut budget_exhausted = false;
        let mut steering_interrupted = false;
        let mut serial_mutation_failed = false;
        let outcome: Result<ToolPipelineSettlement, String> = async {
            loop {
                while let Some((request, preparation, result)) = ready.remove(&committed) {
                    let status = self.finish_native(&request, &preparation, result)?;
                    if !preparation.parallel
                        && is_serial_fail_fast_tool(&request.model_call.name)
                        && matches!(
                            status,
                            AgentToolResultStatus::Failed
                                | AgentToolResultStatus::Rejected
                                | AgentToolResultStatus::TimedOut
                        )
                    {
                        serial_mutation_failed = true;
                    }
                    committed += 1;
                }
                let cancelled = !entry.is_admitting() || entry.cancellation().is_cancelled();
                if !cancelled && !steering_interrupted && next < calls.len() {
                    steering_interrupted = self
                        .sessions
                        .driver_control(&entry.session_id)
                        .ok()
                        .is_some_and(|(_, inbox)| {
                            inbox.next_step.iter().any(|message| {
                                message.source.kind == super::AgentMessageSourceKind::User
                                    && !inbox.paused_ids.contains(&message.message_id)
                            })
                        });
                }
                if !cancelled
                    && !steering_interrupted
                    && !budget_exhausted
                    && !draining_barrier
                    && next < calls.len()
                    && running.len() < limit
                {
                    let call = &calls[next];
                    if serial_mutation_failed && is_serial_fail_fast_tool(&call.name) {
                        if !running.is_empty() {
                            draining_barrier = true;
                            continue;
                        }
                        self.commit_not_started(
                            &request_for(call.clone()),
                            "skippedAfterPriorToolFailure",
                        )?;
                        next += 1;
                        committed += 1;
                        continue;
                    }
                    let interaction_check = self.sessions.read_events(&entry.session_id, |events| {
                        super::user_questions::check_target(events, turn_id, &target)
                            .and_then(|()| super::user_questions::check_queue(events, step_id, call))
                            .and_then(|()| {
                                super::user_questions::check_call(
                                    events,
                                    turn_id,
                                    call,
                                    calls.len(),
                                )
                            })
                    })?;
                    if let Err(reason) = interaction_check {
                        if !running.is_empty() { draining_barrier = true; continue; }
                        self.commit_prepare_failure(&request_for(call.clone()), &reason)?;
                        next += 1; committed += 1; continue;
                    }
                    if let Some(subagent) = &entry.subagent {
                        // Every dispatched or pending call already has a durable reservation.
                        // Preparation is synchronous, so there is no unrecorded concurrent admission.
                        let (used, reserved) = self.sessions.read_events(&entry.session_id, |events| {
                            let used = admitted_tool_calls(events);
                            let reserved = events.iter().any(|event| {
                                event.step_id.as_deref() == Some(step_id)
                                    && matches!(
                                        &event.payload,
                                        AgentSessionEventPayload::ToolCall { call: previous }
                                            if previous.call_id == call.call_id
                                    )
                            });
                            (used, reserved)
                        })?;
                        if subagent.budget.max_tool_calls.is_some_and(|limit| used >= limit)
                            && !reserved
                        {
                            budget_exhausted = true;
                            continue;
                        }
                    }
                    if call.name == super::skills::SKILL_TOOL {
                        if !running.is_empty() { draining_barrier = true; continue; }
                        self.process_skill_call(entry, turn_id, step_id, request_id, target.clone(), call.clone()).await?;
                        next += 1; committed += 1; continue;
                    }
                    if call.name == super::tool_output::READ_TOOL_RESULT {
                        if !running.is_empty() {
                            draining_barrier = true;
                            continue;
                        }
                        self.process_result_read(entry, turn_id, step_id, request_id, target.clone(), call.clone()).await?;
                        next += 1; committed += 1; continue;
                    }
                    if super::user_questions::is_question_tool(&call.name) {
                        if !running.is_empty() {
                            draining_barrier = true;
                            continue;
                        }
                        match self.request_question(
                            entry,
                            turn_id,
                            step_id,
                            request_id,
                            call.clone(),
                        )? {
                            ToolPipelineSettlement::Completed => {
                                next += 1;
                                committed += 1;
                                continue;
                            }
                            ToolPipelineSettlement::Waiting => {
                                return Ok(ToolPipelineSettlement::Waiting);
                            }
                            ToolPipelineSettlement::Cancelled => {
                                continue;
                            }
                        }
                    }
                    if super::skill_proposals::is_proposal_tool(&call.name) {
                        if !running.is_empty() {
                            draining_barrier = true;
                            continue;
                        }
                        match self.request_skill_proposal(
                            entry,
                            turn_id,
                            step_id,
                            request_id,
                            call.clone(),
                        )? {
                            ToolPipelineSettlement::Completed => {
                                next += 1;
                                committed += 1;
                                continue;
                            }
                            ToolPipelineSettlement::Waiting => {
                                return Ok(ToolPipelineSettlement::Waiting);
                            }
                            ToolPipelineSettlement::Cancelled => {
                                continue;
                            }
                        }
                    }
                    if super::memory::is_memory_tool(&call.name) {
                        if !running.is_empty() {
                            draining_barrier = true;
                            continue;
                        }
                        self.process_memory_call(
                            entry,
                            turn_id,
                            step_id,
                            request_id,
                            target.clone(),
                            call.clone(),
                        )?;
                        next += 1;
                        committed += 1;
                        continue;
                    }
                    if super::app_actions::is_app_control_tool(&call.name) {
                        if !running.is_empty() {
                            draining_barrier = true;
                            continue;
                        }
                        self.process_app_control_call(
                            entry,
                            turn_id,
                            step_id,
                            request_id,
                            permission_mode,
                            target.clone(),
                            call.clone(),
                        )
                        .await?;
                        next += 1;
                        committed += 1;
                        continue;
                    }
                    if is_session_tool(&call.name) || is_orchestration_tool(&call.name) {
                        if !running.is_empty() {
                            draining_barrier = true;
                            continue;
                        }
                        if is_orchestration_tool(&call.name) {
                            if let Err(reason) = self.ensure_execution_effect(&entry.session_id, orchestration_effect(&call.name)) {
                                self.commit_prepare_failure(&request_for(call.clone()), &reason)?;
                                next += 1;
                                committed += 1;
                                continue;
                            }
                        }
                        if is_session_tool(&call.name) {
                            self.process_session_call(
                                entry,
                                turn_id,
                                step_id,
                                request_id,
                                target.clone(),
                                call.clone(),
                            )?;
                            next += 1;
                            committed += 1;
                            continue;
                        }
                        if matches!(
                            call.name.as_str(),
                            "spawn_one_shot_agent" | "spawn_continuable_agent"
                        ) && limit > 1
                        {
                            let spawn_tool_name = call.name.as_str();
                            let mut batch = vec![call.clone()];
                            let max_batch = limit.min(calls.len() - next);
                            let mut used_budget = if let Some(subagent) = &entry.subagent {
                                let events = self.sessions.all_events(&entry.session_id)?;
                                let first_reserved = events.iter().any(|event| {
                                    event.step_id.as_deref() == Some(step_id)
                                        && matches!(&event.payload, AgentSessionEventPayload::ToolCall { call: previous } if previous.call_id == call.call_id)
                                });
                                let unreserved = u32::from(!first_reserved);
                                Some((
                                    subagent.budget.max_tool_calls,
                                    admitted_tool_calls(&events),
                                    unreserved,
                                    events,
                                ))
                            } else {
                                None
                            };
                            while batch.len() < max_batch {
                                let candidate = &calls[next + batch.len()];
                                if candidate.name != spawn_tool_name {
                                    break;
                                }
                                if self
                                    .sessions
                                    .read_events(&entry.session_id, |events| {
                                        super::user_questions::check_target(
                                            events,
                                            turn_id,
                                            &target,
                                        )
                                        .and_then(|()| {
                                            super::user_questions::check_queue(
                                                events,
                                                step_id,
                                                candidate,
                                            )
                                        })
                                        .and_then(|()| {
                                            super::user_questions::check_call(
                                                events,
                                                turn_id,
                                                candidate,
                                                calls.len(),
                                            )
                                        })
                                    })?
                                    .is_err()
                                {
                                    break;
                                }
                                if let Some((Some(max_calls), used, unreserved, events)) =
                                    &mut used_budget
                                {
                                    let reserved = events.iter().any(|event| {
                                        event.step_id.as_deref() == Some(step_id)
                                            && matches!(&event.payload, AgentSessionEventPayload::ToolCall { call: previous } if previous.call_id == candidate.call_id)
                                    });
                                    if !reserved {
                                        if used.saturating_add(*unreserved) >= *max_calls {
                                            break;
                                        }
                                        *unreserved = unreserved.saturating_add(1);
                                    }
                                }
                                batch.push(candidate.clone());
                            }
                            if batch.len() > 1 {
                                let completed = self
                                    .process_parallel_one_shot_spawns(
                                        entry,
                                        turn_id,
                                        step_id,
                                        request_id,
                                        target.clone(),
                                        batch,
                                    )
                                    .await?;
                                next += completed;
                                committed += completed;
                                continue;
                            }
                        }
                        if !self
                            .process_orchestration_call(
                                entry,
                                turn_id,
                                step_id,
                                request_id,
                                target.clone(),
                                call.clone(),
                            )
                            .await?
                        {
                            continue;
                        }
                        next += 1;
                        committed += 1;
                        continue;
                    }
                    let request = request_for(call.clone());
                    let pre_prepared = if !running.is_empty() {
                        // Probe policy without lifecycle hooks. A barrier's before_tool must
                        // observe every preceding committed result, exactly once at admission.
                        // When overlap is allowed, reuse the prepared token directly instead of
                        // calling prepare_native a second time.
                        match self.prepare_native(&request) {
                            Ok(probe) if probe.parallel && !probe.requires_approval && !probe.exclusive => {
                                Some(probe)
                            }
                            Ok(probe) => {
                                let _lease = PreparedLease::new(self.native.clone(), &probe.token);
                                draining_barrier = true;
                                continue;
                            }
                            Err(_) => {
                                draining_barrier = true;
                                continue;
                            }
                        }
                    } else {
                        None
                    };
                    let prepared = self.prepare_request_with_probe(&request, pre_prepared);
                    let preparation = match prepared {
                        Ok(value) => value,
                        Err(error) => {
                            // A preparation failure is ordered behind all earlier results.
                            // Hook infrastructure failures stop admission; policy/schema rejection is a result.
                            if error.starts_with("beforeToolHookFailed:") {
                                return Err(error);
                            }
                            while let Some((index, request, preparation, result)) =
                                running.next().await
                            {
                                ready.insert(index, (request, preparation, result));
                            }
                            while let Some((request, preparation, result)) =
                                ready.remove(&committed)
                            {
                                let _ = self.finish_native(&request, &preparation, result)?;
                                committed += 1;
                            }
                            self.commit_prepare_failure(&request, &error)?;
                            if is_serial_fail_fast_tool(&request.model_call.name) {
                                serial_mutation_failed = true;
                            }
                            next += 1;
                            committed += 1;
                            continue;
                        }
                    };
                    let lease = PreparedLease::new(self.native.clone(), &preparation.token);
                    if let Err(error) = self.ensure_capability(
                        entry,
                        &request.model_call.name,
                        preparation
                            .call
                            .effect
                            .unwrap_or(AgentSessionEffect::Unknown),
                        &request.target.target_id,
                    ) {
                        drop(lease);
                        while let Some((index, request, preparation, result)) =
                            running.next().await
                        {
                            ready.insert(index, (request, preparation, result));
                        }
                        while let Some((request, preparation, result)) = ready.remove(&committed) {
                            let _ = self.finish_native(&request, &preparation, result)?;
                            committed += 1;
                        }
                        self.commit_prepare_failure(&request, &error)?;
                        if is_serial_fail_fast_tool(&request.model_call.name) {
                            serial_mutation_failed = true;
                        }
                        next += 1;
                        committed += 1;
                        continue;
                    }
                    if !entry.is_admitting() || entry.cancellation().is_cancelled() {
                        continue;
                    }
                    if entry.subagent.is_some() {
                        if let Some(reason) = self.sessions.read_events(&entry.session_id, |events| {
                            super::child_recovery::completed_recovery_operation(
                                events,
                                turn_id,
                                &preparation.call,
                            )
                        })? {
                            while let Some((index, request, preparation, result)) = running.next().await {
                                ready.insert(index, (request, preparation, result));
                            }
                            while let Some((request, preparation, result)) = ready.remove(&committed) {
                                self.finish_native(&request, &preparation, result)?;
                                committed += 1;
                            }
                            self.commit_prepare_failure(&request, &reason)?;
                            next += 1;
                            committed += 1;
                            continue;
                        }
                    }
                    let parallel = preparation.parallel
                        && !preparation.requires_approval
                        && !preparation.exclusive;
                    if !parallel && !running.is_empty() {
                        // Policy changed inside the admission hook itself. Do not reuse its
                        // earlier allow decision after draining, or invoke it twice.
                        while let Some((index, request, preparation, result)) = running.next().await
                        {
                            ready.insert(index, (request, preparation, result));
                        }
                        while let Some((request, preparation, result)) = ready.remove(&committed) {
                            self.finish_native(&request, &preparation, result)?;
                            committed += 1;
                        }
                        self.commit_prepare_failure(
                            &request,
                            "Native policy changed during admission; request a fresh call",
                        )?;
                        next += 1;
                        committed += 1;
                        continue;
                    }
                    let mut preparation = preparation;
                    if preparation.requires_approval {
                        if let Some(rule) = derive_session_allow_rule(&request, &preparation) {
                            if self.is_rule_allowed_for_session(&request.session_id, &rule) {
                                preparation.requires_approval = false;
                            }
                        }
                    }
                    if preparation.requires_approval {
                        if let Some(database) = self.memory_database() {
                            if let Some(host_rule) =
                                derive_persistent_host_allow_rule(&database, &request, &preparation)
                            {
                                if database
                                    .is_profile_approval_rule_allowed(
                                        &host_rule.profile_id,
                                        host_rule.rule_kind,
                                        &host_rule.rule_key,
                                    )
                                    .unwrap_or(false)
                                {
                                    preparation.requires_approval = false;
                                    let _ = database.record_profile_approval_auto_hit(
                                        &host_rule.profile_id,
                                        host_rule.rule_kind,
                                        &host_rule.rule_key,
                                        crate::db::current_timestamp_ms(),
                                    );
                                }
                            }
                        }
                    }
                    if preparation.requires_approval {
                        let settlement = entry.with_input_admission(|| {
                            self.process_prepared(
                                entry,
                                request,
                                preparation,
                                calls[next + 1..].to_vec(),
                            )
                        })?;
                        let Some(settlement) = settlement else { continue; };
                        lease.transfer();
                        return Ok(settlement);
                    }
                    let cancellation = entry.tool_cancellation()?;
                    let journal = self.runner_dispatch_journal(entry, &request, &preparation);
                    if entry.with_input_admission(|| {
                        self.append_auto_approved_call(&request, &preparation)?;
                        if journal.is_none() {
                            self.append_execution_dispatch(&request, &preparation)?;
                        }
                        Ok(())
                    })?.is_none() { continue; }
                    // spawn_blocking starts now; the pool owns its join until actual completion.
                    let native = self.native.clone();
                    let token = preparation.token.clone();
                    let worker = tokio::task::spawn_blocking(move || {
                        let _lease = lease;
                        native.execute_with_runner_journal(&token, true, cancellation, journal)
                    });
                    let index = next;
                    running.push(async move {
                        let result = worker
                            .await
                            .map_err(|error| format!("Native tool worker failed: {error}"));
                        (index, request, preparation, result)
                    });
                    next += 1;
                    if !parallel {
                        draining_barrier = true;
                    }
                    continue;
                }
                if let Some((index, request, preparation, result)) = running.next().await {
                    // Infrastructure failure stops replenishment immediately, even if an
                    // earlier model-order result is still blocked.
                    if let Err(error) = &result {
                        return Err(error.clone());
                    }
                    ready.insert(index, (request, preparation, result));
                    if running.is_empty() {
                        draining_barrier = false;
                    }
                    continue;
                }
                if cancelled || steering_interrupted || budget_exhausted {
                    let reason = if cancelled {
                        "cancelled"
                    } else if steering_interrupted {
                        "supersededByUserSteering"
                    } else {
                        "subagentToolBudgetExceeded"
                    };
                    for call in &calls[next..] {
                        self.commit_not_started(&request_for(call.clone()), reason)?;
                    }
                    if budget_exhausted && !cancelled {
                        return Err(
                            "subagentToolBudgetExceeded: no remaining tool admissions".into()
                        );
                    }
                    if steering_interrupted && !cancelled {
                        return Ok(ToolPipelineSettlement::Completed);
                    }
                    return Ok(ToolPipelineSettlement::Cancelled);
                }
                if next == calls.len() {
                    return Ok(ToolPipelineSettlement::Completed);
                }
                draining_barrier = false;
            }
        }
        .await;
        // No early return may detach an already dispatched worker, even on storage/hook failure.
        if outcome.is_err() {
            #[cfg(test)]
            self.failure_observed.notify_one();
            while running.next().await.is_some() {}
            // Dispatched calls without committed results intentionally stay uncertain on replay.
            if !outcome
                .as_ref()
                .is_err_and(|error| error.starts_with("subagentToolBudgetExceeded:"))
            {
                let events = self.sessions.all_events(&entry.session_id);
                if let Ok(events) = events {
                    for call in &calls[next..] {
                        if !events.iter().any(|event| event.step_id.as_deref() == Some(step_id)
                            && matches!(&event.payload, AgentSessionEventPayload::ToolCall { call: accepted }
                                if accepted.call_id == call.call_id))
                            && self.commit_not_started(
                                &request_for(call.clone()),
                                if outcome.as_ref().is_err_and(|error| is_terminal_target_unavailable(error)) {
                                    "terminalTargetUnavailable"
                                } else if outcome.as_ref().is_err_and(|error| is_terminal_call_blocked(error)) {
                                    "terminalExecutionBlocked"
                                } else if outcome.as_ref().is_err_and(|error| error.starts_with("ephemeralInputRecoveryRequired:")) {
                                    "ephemeralInputRecoveryRequired"
                                } else {
                                    "schedulerFailure"
                                },
                            ).is_err()
                        {
                            break;
                        }
                    }
                }
            }
        }
        let settlement = match outcome {
            Ok(value) => value,
            Err(error) if error.starts_with("subagentToolBudgetExceeded:") => return Err(error),
            Err(error) if error.starts_with("ephemeralInputRecoveryRequired:") => {
                return Err(error)
            }
            Err(error) if is_terminal_call_blocked(&error) => return Err(error),
            Err(error) => return Err(format!("toolSchedulerFailure: {error}")),
        };
        if settlement == ToolPipelineSettlement::Completed {
            self.sessions.append(
                &entry.session_id,
                Some(turn_id.into()),
                Some(step_id.into()),
                AgentSessionEventPayload::StepEnd {
                    reason: "toolsCompleted".into(),
                },
            )?;
            entry.set_scope(Some(AgentActiveScope {
                turn_id: turn_id.into(),
                step_id: None,
            }))?;
        }
        Ok(settlement)
    }

    pub(crate) fn restore_skill_phase(&self, entry: &Arc<AgentEntry>) -> Result<(), String> {
        let events = self.sessions.all_events(&entry.session_id)?;
        if let Some((turn, step, _)) = super::skill_runtime::resumable_skill_queue(&events) {
            if super::user_questions::records(&events)
                .iter()
                .any(|q| q.identity.step_id == step && q.answer.is_none() && !q.cancelled)
            {
                return Ok(());
            }
            let ended = events.iter().any(|e| {
                e.step_id.as_deref() == Some(&step)
                    && matches!(e.payload, AgentSessionEventPayload::StepEnd { .. })
            });
            entry.set_scope(Some(AgentActiveScope {
                turn_id: turn,
                step_id: (!ended).then_some(step),
            }))?;
            entry.set_phase(AgentLifecyclePhase::Running)?;
        }
        Ok(())
    }
    pub(crate) async fn continue_skills(
        &self,
        entry: &Arc<AgentEntry>,
    ) -> Result<Option<ToolPipelineSettlement>, String> {
        let events = self.sessions.all_events(&entry.session_id)?;
        let Some((turn, step, request)) = super::skill_runtime::resumable_skill_queue(&events)
        else {
            return Ok(None);
        };
        if entry.scope()?.and_then(|s| s.step_id).as_deref() != Some(&step) {
            return Ok(None);
        }
        let calls = events
            .iter()
            .find_map(|e| {
                if e.step_id.as_deref() == Some(&step) {
                    match &e.payload {
                        AgentSessionEventPayload::AssistantMessage { content, .. } => {
                            Some(super::assistant_tool_calls(content))
                        }
                        _ => None,
                    }
                } else {
                    None
                }
            })
            .ok_or("missing Skills assistant queue")?;
        let remaining = calls.into_iter().filter(|c| !events.iter().any(|e| e.step_id.as_deref() == Some(&step) && matches!(&e.payload, AgentSessionEventPayload::ToolResult { call_id, .. } if call_id == &c.call_id))).map(|c| ModelToolCall { call_id:c.call_id,provider_call_id:c.provider_call_id,name:c.name,arguments:c.arguments }).collect();
        self.process_model_calls(entry, &turn, &step, &request, remaining)
            .await
            .map(Some)
    }

    async fn process_result_read(
        &self,
        entry: &Arc<AgentEntry>,
        turn_id: &str,
        step_id: &str,
        request_id: &str,
        target: AgentSessionTarget,
        call: ModelToolCall,
    ) -> Result<(), String> {
        self.ensure_capability(
            entry,
            &call.name,
            AgentSessionEffect::ReadOnly,
            &target.target_id,
        )?;
        let task_id = self.sessions.snapshot(&entry.session_id)?.header.task_id;
        let before = AgentBeforeToolContext {
            session_id: entry.session_id.clone(),
            task_id: task_id.clone(),
            turn_id: turn_id.into(),
            step_id: step_id.into(),
            request_id: request_id.into(),
            call_id: call.call_id.clone(),
            name: call.name.clone(),
            arguments: call.arguments.clone(),
            target: target.clone(),
        };
        for decision in self.hooks.before_tool(&before)? {
            if let AgentBeforeToolDecision::Reject { reason } = decision {
                return Err(reason);
            }
        }
        let recorded = RecordedToolCall {
            call_id: call.call_id.clone(),
            provider_call_id: call.provider_call_id.clone(),
            name: call.name.clone(),
            native_name: Some(call.name.clone()),
            arguments: call.arguments.clone(),
            title: Some("Read stored tool result".into()),
            effect: Some(AgentSessionEffect::ReadOnly),
            target: Some(target.clone()),
        };
        let payloads = vec![
            AgentSessionEventPayload::ToolCall {
                call: recorded.clone(),
            },
            AgentSessionEventPayload::ToolApproval {
                request_id: request_id.into(),
                call_id: call.call_id.clone(),
                approval_id: None,
                status: AgentToolApprovalStatus::Approved,
                risk: Some(AgentSessionEffect::ReadOnly),
                reason: Some("sessionToolResultReadAuthorized".into()),
                expires_at_unix_ms: None,
                prompt: None,
            },
            AgentSessionEventPayload::ToolExecution {
                call_id: call.call_id.clone(),
                status: AgentToolExecutionStatus::Dispatched,
                idempotency: "yes".into(),
            },
        ];
        self.sessions.append_batch(
            &entry.session_id,
            payloads
                .into_iter()
                .map(|payload| AgentScopedPayload {
                    turn_id: Some(turn_id.into()),
                    step_id: Some(step_id.into()),
                    payload,
                })
                .collect(),
        )?;
        let sessions = self.sessions.clone();
        let artifacts = self.artifacts.clone();
        let session_id = entry.session_id.clone();
        let arguments = call.arguments.clone();
        let read = if entry.cancellation().is_cancelled() {
            Err("cancelled".into())
        } else {
            tokio::task::spawn_blocking(move || {
                super::tool_output::read_result(&sessions, &artifacts, &session_id, arguments)
            })
            .await
            .map_err(|error| format!("Tool result read task failed: {error}"))?
        };
        let read = if entry.cancellation().is_cancelled() {
            Err("cancelled".into())
        } else {
            read
        };
        let (status, summary, data) = match read {
            Ok(data) => (
                AgentToolResultStatus::Completed,
                "Read stored tool result range".into(),
                Some(data),
            ),
            Err(error) => (
                if entry.cancellation().is_cancelled() {
                    AgentToolResultStatus::Cancelled
                } else {
                    AgentToolResultStatus::Failed
                },
                error,
                None,
            ),
        };
        let preparation = NativeToolPreparation {
            token: String::new(),
            call: recorded,
            requires_approval: false,
            prompt: String::new(),
            expires_at_unix_ms: 0,
            idempotency: NativeToolIdempotency::Yes,
            parallel: false,
            exclusive: true,
        };
        let header = self.sessions.snapshot(&entry.session_id)?.header;
        let request = NativeToolRequest {
            session_id: entry.session_id.clone(),
            task_id,
            goal: header.goal,
            success_criteria: header.success_criteria,
            execution_surface: header.execution_surface,
            turn_id: turn_id.into(),
            step_id: step_id.into(),
            request_id: request_id.into(),
            model_call: call.clone(),
            target: target.clone(),
            scratch_target: self
                .sessions
                .scratch_ownership_target(&entry.session_id, &target)?,
            permission_mode: header
                .permission_mode
                .unwrap_or(super::AgentSessionPermissionMode::RequestApproval),
        };
        self.finish_native(
            &request,
            &preparation,
            Ok(Ok(NativeToolResult {
                call_id: call.call_id,
                native_name: call.name,
                target_id: target.target_id,
                effect: AgentSessionEffect::ReadOnly,
                status,
                summary,
                data,
                duration_ms: None,
                evidence_refs: vec![],
                artifacts: vec![],
            })),
        )
        .map(|_| ())
    }

    async fn process_skill_call(
        &self,
        entry: &Arc<AgentEntry>,
        turn_id: &str,
        step_id: &str,
        request_id: &str,
        target: AgentSessionTarget,
        call: ModelToolCall,
    ) -> Result<(), String> {
        use super::skills::*;
        let recorded = RecordedToolCall {
            call_id: call.call_id.clone(),
            provider_call_id: call.provider_call_id.clone(),
            name: call.name.clone(),
            native_name: Some(SKILL_TOOL.into()),
            arguments: call.arguments.clone(),
            title: Some("Load Skill".into()),
            effect: Some(AgentSessionEffect::ReadOnly),
            target: Some(target.clone()),
        };
        let events = self.sessions.all_events(&entry.session_id)?;
        if !events.iter().any(|e| e.step_id.as_deref() == Some(step_id) && matches!(&e.payload, AgentSessionEventPayload::ToolCall { call: c } if c.call_id == call.call_id)) {
            self.sessions.append(&entry.session_id, Some(turn_id.into()), Some(step_id.into()), AgentSessionEventPayload::ToolCall { call: recorded.clone() })?;
        }
        let load = async {
            self.ensure_capability(
                entry,
                SKILL_TOOL,
                AgentSessionEffect::ReadOnly,
                &target.target_id,
            )?;
            let before = AgentBeforeToolContext {
                session_id: entry.session_id.clone(),
                task_id: self.sessions.snapshot(&entry.session_id)?.header.task_id,
                turn_id: turn_id.into(),
                step_id: step_id.into(),
                request_id: request_id.into(),
                call_id: call.call_id.clone(),
                name: SKILL_TOOL.into(),
                arguments: call.arguments.clone(),
                target: target.clone(),
            };
            for decision in self.hooks.before_tool(&before)? {
                if let AgentBeforeToolDecision::Reject { reason } = decision {
                    return Err(reason);
                }
            }
            let args: SkillArguments = serde_json::from_value(call.arguments.clone())
                .map_err(|e| format!("Invalid skill arguments: {e}"))?;
            self.skills
                .load(
                    &entry.session_id,
                    &args.name,
                    SkillInvocationKind::Model,
                    Vec::new(),
                    Some((request_id.into(), call.call_id.clone())),
                    entry.cancellation(),
                )
                .await
        }
        .await;
        if load.is_ok() {
            let current = self.sessions.all_events(&entry.session_id)?;
            if !current.iter().any(|e| e.step_id.as_deref() == Some(step_id) && matches!(&e.payload, AgentSessionEventPayload::ToolApproval { call_id, .. } if call_id == &call.call_id)) {
                self.sessions.append(&entry.session_id, Some(turn_id.into()), Some(step_id.into()), AgentSessionEventPayload::ToolApproval { request_id: request_id.into(), call_id: call.call_id.clone(), approval_id: None, status: AgentToolApprovalStatus::Approved, risk: Some(AgentSessionEffect::ReadOnly), reason: Some("frozenSkillsReadAuthorized".into()), expires_at_unix_ms: None, prompt: None })?;
            }
            if !current.iter().any(|e| e.step_id.as_deref() == Some(step_id) && matches!(&e.payload, AgentSessionEventPayload::ToolExecution { call_id, .. } if call_id == &call.call_id)) {
                self.sessions.append(&entry.session_id, Some(turn_id.into()), Some(step_id.into()), AgentSessionEventPayload::ToolExecution { call_id: call.call_id.clone(), status: AgentToolExecutionStatus::Dispatched, idempotency: "yes".into() })?;
            }
        }
        let (status, summary, data) = match load {
            Ok(loaded) => (
                AgentToolResultStatus::Completed,
                format!("Loaded Skill {}", loaded.name),
                Some(serde_json::to_value(loaded).map_err(|e| e.to_string())?),
            ),
            Err(error) => (
                if entry.cancellation().is_cancelled() {
                    AgentToolResultStatus::Cancelled
                } else {
                    AgentToolResultStatus::Failed
                },
                error,
                None,
            ),
        };
        let header = self.sessions.snapshot(&entry.session_id)?.header;
        let request = NativeToolRequest {
            session_id: entry.session_id.clone(),
            task_id: self.sessions.snapshot(&entry.session_id)?.header.task_id,
            goal: header.goal,
            success_criteria: header.success_criteria,
            turn_id: turn_id.into(),
            step_id: step_id.into(),
            request_id: request_id.into(),
            model_call: call.clone(),
            target: target.clone(),
            scratch_target: self
                .sessions
                .scratch_ownership_target(&entry.session_id, &target)?,
            permission_mode: header
                .permission_mode
                .unwrap_or(super::AgentSessionPermissionMode::RequestApproval),
            execution_surface: header.execution_surface,
        };
        let preparation = NativeToolPreparation {
            token: String::new(),
            call: recorded,
            requires_approval: false,
            prompt: String::new(),
            expires_at_unix_ms: 0,
            idempotency: NativeToolIdempotency::Yes,
            parallel: false,
            exclusive: true,
        };
        self.finish_native(
            &request,
            &preparation,
            Ok(Ok(NativeToolResult {
                call_id: call.call_id,
                native_name: SKILL_TOOL.into(),
                target_id: target.target_id,
                effect: AgentSessionEffect::ReadOnly,
                status,
                summary,
                data,
                duration_ms: None,
                evidence_refs: Vec::new(),
                artifacts: Vec::new(),
            })),
        )
        .map(|_| ())
    }

    fn process_session_call(
        &self,
        entry: &Arc<AgentEntry>,
        turn_id: &str,
        step_id: &str,
        request_id: &str,
        target: AgentSessionTarget,
        call: ModelToolCall,
    ) -> Result<(), String> {
        debug_assert_eq!(call.name, "update_plan");
        self.ensure_capability(
            entry,
            &call.name,
            AgentSessionEffect::None,
            &target.target_id,
        )?;
        let recorded = RecordedToolCall {
            call_id: call.call_id.clone(),
            provider_call_id: call.provider_call_id.clone(),
            name: call.name.clone(),
            native_name: None,
            arguments: call.arguments.clone(),
            title: Some("Update task plan".into()),
            effect: Some(AgentSessionEffect::None),
            target: Some(target),
        };
        let parsed = self
            .sessions
            .read_events(&entry.session_id, |events| {
                let (plan_version, arguments) =
                    parse_update_plan_arguments(call.arguments.clone(), events)?;
                check_same_step_completion_after_tool_failure(
                    events,
                    turn_id,
                    step_id,
                    &arguments.steps,
                )?;
                Ok((plan_version, arguments))
            })
            .and_then(|parsed| parsed);
        let mut payloads = vec![
            AgentScopedPayload {
                turn_id: Some(turn_id.into()),
                step_id: Some(step_id.into()),
                payload: AgentSessionEventPayload::ToolCall { call: recorded },
            },
            AgentScopedPayload {
                turn_id: Some(turn_id.into()),
                step_id: Some(step_id.into()),
                payload: AgentSessionEventPayload::ToolApproval {
                    request_id: request_id.into(),
                    call_id: call.call_id.clone(),
                    approval_id: None,
                    status: AgentToolApprovalStatus::Approved,
                    risk: Some(AgentSessionEffect::None),
                    reason: Some("sessionRuntimeAuthorized".into()),
                    expires_at_unix_ms: None,
                    prompt: None,
                },
            },
            AgentScopedPayload {
                turn_id: Some(turn_id.into()),
                step_id: Some(step_id.into()),
                payload: AgentSessionEventPayload::ToolExecution {
                    call_id: call.call_id.clone(),
                    status: AgentToolExecutionStatus::Dispatched,
                    idempotency: "conditional".into(),
                },
            },
        ];
        match parsed {
            Ok((plan_version, arguments)) => {
                let counts = arguments
                    .steps
                    .iter()
                    .fold([0_usize; 5], |mut counts, step| {
                        let index = match step.status {
                            super::AgentPlanStepStatus::Pending => 0,
                            super::AgentPlanStepStatus::InProgress => 1,
                            super::AgentPlanStepStatus::Completed => 2,
                            super::AgentPlanStepStatus::Blocked => 3,
                            super::AgentPlanStepStatus::Failed => 4,
                        };
                        counts[index] += 1;
                        counts
                    });
                let mut summary = format!(
                    "Updated task plan: {} pending, {} in progress, {} completed, {} blocked, {} failed (version {})",
                    counts[0], counts[1], counts[2], counts[3], counts[4], plan_version
                );
                if let Some(explanation) = arguments.explanation {
                    summary.push_str(". ");
                    summary.push_str(&explanation);
                }
                payloads.push(AgentScopedPayload {
                    turn_id: Some(turn_id.into()),
                    step_id: Some(step_id.into()),
                    payload: AgentSessionEventPayload::TaskPlan {
                        version: plan_version,
                        steps: arguments.steps,
                    },
                });
                payloads.push(AgentScopedPayload {
                    turn_id: Some(turn_id.into()),
                    step_id: Some(step_id.into()),
                    payload: AgentSessionEventPayload::ToolResult {
                        call_id: call.call_id,
                        name: call.name,
                        status: AgentToolResultStatus::Completed,
                        summary,
                        data: Some(serde_json::json!({
                            "planVersion": plan_version,
                            "counts": {
                                "pending": counts[0],
                                "inProgress": counts[1],
                                "completed": counts[2],
                                "blocked": counts[3],
                                "failed": counts[4]
                            }
                        })),
                        duration_ms: None,
                        evidence_refs: Vec::new(),
                    },
                });
            }
            Err(error) => payloads.push(AgentScopedPayload {
                turn_id: Some(turn_id.into()),
                step_id: Some(step_id.into()),
                payload: AgentSessionEventPayload::ToolResult {
                    call_id: call.call_id,
                    name: call.name,
                    status: AgentToolResultStatus::Failed,
                    summary: error,
                    data: None,
                    duration_ms: None,
                    evidence_refs: Vec::new(),
                },
            }),
        }
        self.sessions.append_batch(&entry.session_id, payloads)?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn process_memory_call(
        &self,
        entry: &Arc<super::AgentEntry>,
        turn_id: &str,
        step_id: &str,
        request_id: &str,
        target: AgentSessionTarget,
        call: ModelToolCall,
    ) -> Result<(), String> {
        let title = match call.name.as_str() {
            super::memory::RECORD_HOST_FACTS_TOOL => "Record host environment facts",
            super::memory::PROPOSE_MEMORY_TOOL => "Propose memory",
            super::memory::RECALL_HOST_HISTORY_TOOL => "Recall past sessions",
            _ => "Agent memory",
        };
        let effect = if call.name == super::memory::RECALL_HOST_HISTORY_TOOL {
            AgentSessionEffect::ReadOnly
        } else {
            AgentSessionEffect::None
        };
        let recorded = RecordedToolCall {
            call_id: call.call_id.clone(),
            provider_call_id: call.provider_call_id.clone(),
            name: call.name.clone(),
            native_name: None,
            arguments: call.arguments.clone(),
            title: Some(title.into()),
            effect: Some(effect),
            target: Some(target.clone()),
        };
        let mut payloads = vec![
            AgentScopedPayload {
                turn_id: Some(turn_id.into()),
                step_id: Some(step_id.into()),
                payload: AgentSessionEventPayload::ToolCall { call: recorded },
            },
            AgentScopedPayload {
                turn_id: Some(turn_id.into()),
                step_id: Some(step_id.into()),
                payload: AgentSessionEventPayload::ToolApproval {
                    request_id: request_id.into(),
                    call_id: call.call_id.clone(),
                    approval_id: None,
                    status: AgentToolApprovalStatus::Approved,
                    risk: Some(effect),
                    reason: Some("sessionRuntimeAuthorized".into()),
                    expires_at_unix_ms: None,
                    prompt: None,
                },
            },
            AgentScopedPayload {
                turn_id: Some(turn_id.into()),
                step_id: Some(step_id.into()),
                payload: AgentSessionEventPayload::ToolExecution {
                    call_id: call.call_id.clone(),
                    status: AgentToolExecutionStatus::Dispatched,
                    idempotency: "yes".into(),
                },
            },
        ];

        let outcome = if entry.subagent.is_some() {
            Err("Memory tools are only available in root sessions.".into())
        } else if let Some(database) = self.memory_database() {
            super::memory::execute_memory_tool(
                &database,
                &entry.session_id,
                &target,
                &call.name,
                call.arguments,
            )
        } else {
            Err("Agent memory database is not configured.".into())
        };

        match outcome {
            Ok(result) => {
                payloads.push(AgentScopedPayload {
                    turn_id: Some(turn_id.into()),
                    step_id: Some(step_id.into()),
                    payload: AgentSessionEventPayload::ToolResult {
                        call_id: call.call_id,
                        name: call.name,
                        status: AgentToolResultStatus::Completed,
                        summary: result.content,
                        data: Some(result.data),
                        duration_ms: None,
                        evidence_refs: Vec::new(),
                    },
                });
            }
            Err(error) => {
                payloads.push(AgentScopedPayload {
                    turn_id: Some(turn_id.into()),
                    step_id: Some(step_id.into()),
                    payload: AgentSessionEventPayload::ToolResult {
                        call_id: call.call_id,
                        name: call.name,
                        status: AgentToolResultStatus::Rejected,
                        summary: error,
                        data: None,
                        duration_ms: None,
                        evidence_refs: Vec::new(),
                    },
                });
            }
        }
        self.sessions.append_batch(&entry.session_id, payloads)?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn process_app_control_call(
        &self,
        entry: &Arc<AgentEntry>,
        turn_id: &str,
        step_id: &str,
        request_id: &str,
        permission_mode: super::AgentSessionPermissionMode,
        target: AgentSessionTarget,
        call: ModelToolCall,
    ) -> Result<(), String> {
        let effect = match call.name.as_str() {
            super::app_actions::APP_INSPECT_TOOL => AgentSessionEffect::SensitiveRead,
            super::app_actions::APP_SESSION_TOOL
                if matches!(
                    call.arguments.get("action").and_then(Value::as_str),
                    Some("status" | "wait" | "readResult")
                ) =>
            {
                AgentSessionEffect::ReadOnly
            }
            super::app_actions::APP_CONFIGURE_AI_TOOL
            | super::app_actions::APP_TERMINAL_TOOL
            | super::app_actions::APP_SESSION_TOOL => AgentSessionEffect::StateChange,
            _ => AgentSessionEffect::None,
        };
        if entry.subagent.is_some() || target.requires_local_sandbox() {
            self.ensure_capability(entry, &call.name, effect, &target.target_id)?;
        }
        let title = match call.name.as_str() {
            super::app_actions::APP_INSPECT_TOOL => "Inspect ShellSpan workspace",
            super::app_actions::APP_NAVIGATE_TOOL => "Navigate ShellSpan UI",
            super::app_actions::APP_PROPOSE_ACTION_TOOL => "Propose ShellSpan form draft",
            super::app_actions::APP_CONFIGURE_AI_TOOL => "Configure ShellSpan AI model",
            super::app_actions::APP_TERMINAL_TOOL => "Manage ShellSpan terminal",
            super::app_actions::APP_SESSION_TOOL => "Manage ShellSpan AI session",
            _ => "ShellSpan app control",
        };
        let recorded = RecordedToolCall {
            call_id: call.call_id.clone(),
            provider_call_id: call.provider_call_id.clone(),
            name: call.name.clone(),
            native_name: None,
            arguments: call.arguments.clone(),
            title: Some(title.into()),
            effect: Some(effect),
            target: Some(target),
        };
        let mut payloads = vec![
            AgentScopedPayload {
                turn_id: Some(turn_id.into()),
                step_id: Some(step_id.into()),
                payload: AgentSessionEventPayload::ToolCall { call: recorded },
            },
            AgentScopedPayload {
                turn_id: Some(turn_id.into()),
                step_id: Some(step_id.into()),
                payload: AgentSessionEventPayload::ToolApproval {
                    request_id: request_id.into(),
                    call_id: call.call_id.clone(),
                    approval_id: None,
                    status: AgentToolApprovalStatus::Approved,
                    risk: Some(effect),
                    reason: Some("sessionRuntimeAuthorized".into()),
                    expires_at_unix_ms: None,
                    prompt: None,
                },
            },
            AgentScopedPayload {
                turn_id: Some(turn_id.into()),
                step_id: Some(step_id.into()),
                payload: AgentSessionEventPayload::ToolExecution {
                    call_id: call.call_id.clone(),
                    status: AgentToolExecutionStatus::Dispatched,
                    idempotency: if call.name == super::app_actions::APP_INSPECT_TOOL {
                        "yes".into()
                    } else {
                        "conditional".into()
                    },
                },
            },
        ];
        let inspector = self.app_inspector.get();
        let coordinator = self.app_session_coordinator.get();
        let execution_result =
            if super::app_actions::is_async_app_session_call(&call.name, &call.arguments) {
                // Flush the dispatched call immediately so the UI shows live waiting progress.
                self.sessions.append_batch(&entry.session_id, payloads)?;
                payloads = Vec::new();
                super::app_actions::execute_async_app_session_tool(
                    &self.sessions,
                    &entry.session_id,
                    entry.subagent.is_some(),
                    permission_mode,
                    &call.call_id,
                    coordinator.as_deref(),
                    call.arguments,
                    entry.cancellation(),
                )
                .await
            } else {
                let sessions_created_in_turn = if call.name == super::app_actions::APP_SESSION_TOOL
                {
                    self.sessions
                        .read_events(&entry.session_id, |events| {
                            events
                                .iter()
                                .filter(|event| {
                                    event.turn_id.as_deref() == Some(turn_id)
                                        && matches!(
                                            &event.payload,
                                            AgentSessionEventPayload::ToolResult {
                                                name,
                                                status: AgentToolResultStatus::Completed,
                                                data: Some(data),
                                                ..
                                            } if name == super::app_actions::APP_SESSION_TOOL
                                                && data
                                                    .get("sessionAction")
                                                    .and_then(Value::as_str)
                                                    == Some("create")
                                        )
                                })
                                .count()
                        })
                        .unwrap_or(0)
                } else {
                    0
                };
                super::app_actions::execute_app_control_tool(
                    super::app_actions::AppControlCallContext {
                        session_id: &entry.session_id,
                        is_subagent: entry.subagent.is_some(),
                        permission_mode,
                        call_id: &call.call_id,
                        sessions_created_in_turn,
                        sessions: &self.sessions,
                        inspector: inspector.as_deref(),
                        coordinator: coordinator.as_deref(),
                    },
                    &call.name,
                    call.arguments,
                )
            };
        match execution_result {
            Ok(outcome) => {
                let result_status =
                    if outcome.data.get("cancelled").and_then(Value::as_bool) == Some(true) {
                        AgentToolResultStatus::Cancelled
                    } else {
                        AgentToolResultStatus::Completed
                    };
                for extra in outcome.extra_payloads {
                    payloads.push(AgentScopedPayload {
                        turn_id: Some(turn_id.into()),
                        step_id: Some(step_id.into()),
                        payload: extra,
                    });
                }
                payloads.push(AgentScopedPayload {
                    turn_id: Some(turn_id.into()),
                    step_id: Some(step_id.into()),
                    payload: AgentSessionEventPayload::ToolResult {
                        call_id: call.call_id,
                        name: call.name,
                        status: result_status,
                        summary: outcome.summary,
                        data: Some(outcome.data),
                        duration_ms: None,
                        evidence_refs: Vec::new(),
                    },
                });
            }
            Err(error) => {
                let status = if error.starts_with("APP_ACTION_ROOT_ONLY:")
                    || error.starts_with("APP_ACTION_REDACTION_REQUIRED:")
                    || error.starts_with("APP_ACTION_RATE_LIMITED:")
                    || error.starts_with("APP_ACTION_INVALID_TARGET:")
                    || error.starts_with("APP_ACTION_APPROVAL_REQUIRED:")
                    || error.starts_with("APP_ACTION_RECURSION_FORBIDDEN:")
                    || error.starts_with("APP_ACTION_TERMINAL_DISCONNECTED:")
                {
                    AgentToolResultStatus::Rejected
                } else {
                    AgentToolResultStatus::Failed
                };
                payloads.push(AgentScopedPayload {
                    turn_id: Some(turn_id.into()),
                    step_id: Some(step_id.into()),
                    payload: AgentSessionEventPayload::ToolResult {
                        call_id: call.call_id,
                        name: call.name,
                        status,
                        summary: error,
                        data: None,
                        duration_ms: None,
                        evidence_refs: Vec::new(),
                    },
                });
            }
        }
        self.sessions.append_batch(&entry.session_id, payloads)?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn process_orchestration_call(
        &self,
        entry: &Arc<AgentEntry>,
        turn_id: &str,
        step_id: &str,
        request_id: &str,
        target: AgentSessionTarget,
        call: ModelToolCall,
    ) -> Result<bool, String> {
        let effect = orchestration_effect(&call.name);
        self.ensure_capability(entry, &call.name, effect, &target.target_id)?;
        let recorded = RecordedToolCall {
            call_id: call.call_id.clone(),
            provider_call_id: call.provider_call_id.clone(),
            name: call.name.clone(),
            native_name: Some(call.name.clone()),
            arguments: call.arguments.clone(),
            title: Some("Agent orchestration".into()),
            effect: Some(effect),
            target: Some(target.clone()),
        };
        let expires_at_unix_ms =
            current_unix_ms().saturating_add(native_approval_ttl_ms(&entry.session_id));
        if entry
            .with_input_admission(|| {
                self.sessions.append_batch(
                    &entry.session_id,
                    vec![
                        AgentScopedPayload {
                            turn_id: Some(turn_id.into()),
                            step_id: Some(step_id.into()),
                            payload: AgentSessionEventPayload::ToolCall { call: recorded },
                        },
                        AgentScopedPayload {
                            turn_id: Some(turn_id.into()),
                            step_id: Some(step_id.into()),
                            payload: AgentSessionEventPayload::ToolApproval {
                                request_id: request_id.into(),
                                call_id: call.call_id.clone(),
                                approval_id: None,
                                status: AgentToolApprovalStatus::Approved,
                                risk: Some(effect),
                                reason: Some("orchestrationCapabilityAuthorized".into()),
                                expires_at_unix_ms: Some(expires_at_unix_ms),
                                prompt: None,
                            },
                        },
                        AgentScopedPayload {
                            turn_id: Some(turn_id.into()),
                            step_id: Some(step_id.into()),
                            payload: AgentSessionEventPayload::ToolExecution {
                                call_id: call.call_id.clone(),
                                status: AgentToolExecutionStatus::Dispatched,
                                idempotency: "conditional".into(),
                            },
                        },
                    ],
                )
            })?
            .is_none()
        {
            return Ok(false);
        }
        let request = OrchestrationToolRequest {
            parent_session_id: entry.session_id.clone(),
            turn_id: turn_id.into(),
            step_id: step_id.into(),
            call: call.clone(),
        };
        let result = self
            .orchestration
            .runtime()?
            .execute(request, entry.cancellation())
            .await
            .unwrap_or_else(|error| OrchestrationToolResult {
                status: AgentToolResultStatus::Failed,
                summary: error,
                data: None,
                evidence_refs: Vec::new(),
                result_committed: false,
            });
        if !result.result_committed {
            self.sessions.append(
                &entry.session_id,
                Some(turn_id.into()),
                Some(step_id.into()),
                AgentSessionEventPayload::ToolResult {
                    call_id: call.call_id,
                    name: call.name,
                    status: result.status,
                    summary: result.summary,
                    data: result.data,
                    duration_ms: None,
                    evidence_refs: result.evidence_refs,
                },
            )?;
        }
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    async fn process_parallel_one_shot_spawns(
        &self,
        entry: &Arc<AgentEntry>,
        turn_id: &str,
        step_id: &str,
        request_id: &str,
        target: AgentSessionTarget,
        calls: Vec<ModelToolCall>,
    ) -> Result<usize, String> {
        let effect = calls
            .first()
            .map(|call| orchestration_effect(&call.name))
            .unwrap_or_else(|| orchestration_effect("spawn_one_shot_agent"));
        for call in &calls {
            self.ensure_capability(entry, &call.name, effect, &target.target_id)?;
        }
        let expires_at_unix_ms =
            current_unix_ms().saturating_add(native_approval_ttl_ms(&entry.session_id));
        let mut admitted = Vec::with_capacity(calls.len());
        for call in calls {
            let recorded = RecordedToolCall {
                call_id: call.call_id.clone(),
                provider_call_id: call.provider_call_id.clone(),
                name: call.name.clone(),
                native_name: Some(call.name.clone()),
                arguments: call.arguments.clone(),
                title: Some("Agent orchestration".into()),
                effect: Some(effect),
                target: Some(target.clone()),
            };
            let inserted = entry.with_input_admission(|| {
                self.sessions.append_batch(
                    &entry.session_id,
                    vec![
                        AgentScopedPayload {
                            turn_id: Some(turn_id.into()),
                            step_id: Some(step_id.into()),
                            payload: AgentSessionEventPayload::ToolCall { call: recorded },
                        },
                        AgentScopedPayload {
                            turn_id: Some(turn_id.into()),
                            step_id: Some(step_id.into()),
                            payload: AgentSessionEventPayload::ToolApproval {
                                request_id: request_id.into(),
                                call_id: call.call_id.clone(),
                                approval_id: None,
                                status: AgentToolApprovalStatus::Approved,
                                risk: Some(effect),
                                reason: Some("orchestrationCapabilityAuthorized".into()),
                                expires_at_unix_ms: Some(expires_at_unix_ms),
                                prompt: None,
                            },
                        },
                        AgentScopedPayload {
                            turn_id: Some(turn_id.into()),
                            step_id: Some(step_id.into()),
                            payload: AgentSessionEventPayload::ToolExecution {
                                call_id: call.call_id.clone(),
                                status: AgentToolExecutionStatus::Dispatched,
                                idempotency: "conditional".into(),
                            },
                        },
                    ],
                )
            })?;
            if inserted.is_none() {
                if admitted.is_empty() {
                    return Ok(0);
                }
                break;
            }
            admitted.push(call);
        }
        let completed = admitted.len();
        let runtime = self.orchestration.runtime()?;
        let cancellation = entry.cancellation();
        let tasks = admitted.into_iter().map(|call| {
            let runtime = Arc::clone(&runtime);
            let cancellation = cancellation.clone();
            let request = OrchestrationToolRequest {
                parent_session_id: entry.session_id.clone(),
                turn_id: turn_id.into(),
                step_id: step_id.into(),
                call: call.clone(),
            };
            async move {
                let result = runtime
                    .execute(request, cancellation)
                    .await
                    .unwrap_or_else(|error| OrchestrationToolResult {
                        status: AgentToolResultStatus::Failed,
                        summary: error,
                        data: None,
                        evidence_refs: Vec::new(),
                        result_committed: false,
                    });
                (call, result)
            }
        });
        let settled = futures_util::future::join_all(tasks).await;
        for (call, result) in settled {
            if !result.result_committed {
                self.sessions.append(
                    &entry.session_id,
                    Some(turn_id.into()),
                    Some(step_id.into()),
                    AgentSessionEventPayload::ToolResult {
                        call_id: call.call_id,
                        name: call.name,
                        status: result.status,
                        summary: result.summary,
                        data: result.data,
                        duration_ms: None,
                        evidence_refs: result.evidence_refs,
                    },
                )?;
            }
        }
        Ok(completed)
    }

    fn ensure_capability(
        &self,
        entry: &AgentEntry,
        tool_name: &str,
        effect: AgentSessionEffect,
        target_id: &str,
    ) -> Result<(), String> {
        self.ensure_execution_effect(&entry.session_id, effect)?;
        let Some(scope) = entry.capability_scope() else {
            return Ok(());
        };
        if !scope.tool_names.iter().any(|name| name == tool_name)
            || !scope.effects.contains(&effect)
            || !scope
                .target_ids
                .iter()
                .any(|candidate| candidate == target_id)
        {
            return Err(format!(
                "capabilityDenied: {tool_name} exceeds the Agent's delegated scope"
            ));
        }
        Ok(())
    }

    fn prepare_request_with_probe(
        &self,
        request: &NativeToolRequest,
        pre_prepared: Option<NativeToolPreparation>,
    ) -> Result<NativeToolPreparation, String> {
        // Under recovery restrictions, reject unsafe tools before running hooks.
        let prepared = match pre_prepared {
            Some(prepared) => Some(prepared),
            None if self
                .sessions
                .execution_observation_only(&request.session_id)? =>
            {
                Some(self.prepare_native(request)?)
            }
            None => None,
        };
        let lease = prepared
            .as_ref()
            .map(|preparation| PreparedLease::new(self.native.clone(), &preparation.token));
        let before = AgentBeforeToolContext {
            session_id: request.session_id.clone(),
            task_id: request.task_id.clone(),
            turn_id: request.turn_id.clone(),
            step_id: request.step_id.clone(),
            request_id: request.request_id.clone(),
            call_id: request.model_call.call_id.clone(),
            name: request.model_call.name.clone(),
            arguments: request.model_call.arguments.clone(),
            target: request.target.clone(),
        };
        for decision in self
            .hooks
            .before_tool(&before)
            .map_err(|error| format!("beforeToolHookFailed: {error}"))?
        {
            if let AgentBeforeToolDecision::Reject { reason } = decision {
                return Err(format!("beforeToolRejected: {reason}"));
            }
        }
        if let Some(prepared) = prepared {
            if let Some(lease) = lease {
                lease.transfer();
            }
            Ok(prepared)
        } else {
            self.prepare_native(request)
        }
    }

    fn ensure_execution_effect(
        &self,
        session_id: &str,
        effect: AgentSessionEffect,
    ) -> Result<(), String> {
        if !super::recovery::observation_effect_allowed(effect)
            && self.sessions.execution_observation_only(session_id)?
        {
            return Err(super::recovery::UNKNOWN_EXECUTION_WRITE_BLOCKED.into());
        }
        Ok(())
    }

    fn prepare_native(&self, request: &NativeToolRequest) -> Result<NativeToolPreparation, String> {
        self.prepare_native_with_approved_call(request, None)
    }

    fn prepare_native_with_approved_call(
        &self,
        request: &NativeToolRequest,
        approved_call: Option<&RecordedToolCall>,
    ) -> Result<NativeToolPreparation, String> {
        super::model::reject_omitted_input_replay(
            &request.model_call.name,
            &request.model_call.arguments,
        )?;
        if is_observation_only_blocked_tool(&request.model_call.name, false)
            && self
                .sessions
                .execution_observation_only(&request.session_id)?
        {
            return Err(super::recovery::UNKNOWN_EXECUTION_WRITE_BLOCKED.into());
        }
        let mut effective_request = request.clone();
        if effective_request.model_call.name == "edit_file" {
            self.bind_edit_file_precondition(&mut effective_request, approved_call)?;
        }
        let preparation = match approved_call {
            Some(approved) => self
                .native
                .prepare_with_approved_call(effective_request.clone(), Some(approved))?,
            None => self.native.prepare(effective_request.clone())?,
        };
        if let Err(error) = self.validate_preparation(&effective_request, &preparation) {
            self.native.abandon(&preparation.token);
            return Err(error);
        }
        if let Err(error) = self.ensure_execution_effect(
            &effective_request.session_id,
            preparation
                .call
                .effect
                .unwrap_or(AgentSessionEffect::Unknown),
        ) {
            self.native.abandon(&preparation.token);
            return Err(error);
        }
        Ok(preparation)
    }

    fn bind_edit_file_precondition(
        &self,
        request: &mut NativeToolRequest,
        approved_call: Option<&RecordedToolCall>,
    ) -> Result<(), String> {
        let Some(object) = request.model_call.arguments.as_object_mut() else {
            return Ok(());
        };
        let missing_precondition = match object.get("precondition") {
            None | Some(Value::Null) => true,
            Some(_) => false,
        };
        if !missing_precondition {
            return Ok(());
        }
        if let Some(approved) = approved_call {
            // Revalidation after human approval must reuse the frozen digest recorded
            // at proposal time and never re-scan session events or disk state.
            if let Some(frozen) = approved.arguments.get("precondition").cloned() {
                object.insert("precondition".into(), frozen);
                return Ok(());
            }
            return Err("Approved edit_file call is missing its frozen precondition".into());
        }
        let Some(path) = object
            .get("path")
            .and_then(Value::as_str)
            .map(str::to_string)
        else {
            return Ok(());
        };
        let file_scope = object
            .get("fileScope")
            .and_then(Value::as_str)
            .unwrap_or("workspace")
            .to_string();
        let digest = self
            .resolve_observed_file_sha256(
                &request.session_id,
                &request.target,
                &file_scope,
                &path,
            )?
            .ok_or_else(|| {
                format!(
                    "edit_file precondition.sha256 was omitted and no prior read_file digest was found for \"{path}\" on this target; call read_file first."
                )
            })?;
        object.insert(
            "precondition".into(),
            serde_json::json!({ "sha256": digest }),
        );
        Ok(())
    }

    fn resolve_observed_file_sha256(
        &self,
        session_id: &str,
        target: &AgentSessionTarget,
        file_scope: &str,
        requested_path: &str,
    ) -> Result<Option<String>, String> {
        let target_root = target
            .root_path
            .as_deref()
            .or(target.cwd.as_deref())
            .filter(|root| !root.trim().is_empty());
        let expected_key = normalize_observed_file_key(requested_path, target_root);
        let mut events_to_scan: Vec<super::AgentSessionEvent> = Vec::new();
        let snapshot = self.sessions.snapshot(session_id)?;
        if let (Some(parent_id), Some(subagent)) = (
            snapshot.header.parent_session_id.as_deref(),
            snapshot.header.subagent.as_ref(),
        ) {
            if let super::AgentSubagentInheritance::SafePrefix {
                parent_through_seq: Some(boundary),
            } = subagent.inheritance
            {
                if let Ok(parent_events) = self.sessions.all_events(parent_id) {
                    let parent_mask = super::active_event_mask(&parent_events);
                    events_to_scan.extend(
                        parent_events
                            .into_iter()
                            .enumerate()
                            .filter(|(idx, event)| parent_mask[*idx] && event.seq <= boundary)
                            .map(|(_, event)| event),
                    );
                }
            }
        }
        let own_events = self.sessions.all_events(session_id)?;
        let own_mask = super::active_event_mask(&own_events);
        events_to_scan.extend(
            own_events
                .into_iter()
                .enumerate()
                .filter(|(idx, _)| own_mask[*idx])
                .map(|(_, event)| event),
        );

        struct CallMeta {
            target_id: String,
            file_root: Option<String>,
            file_scope: String,
            path: Option<String>,
        }

        let mut calls: std::collections::HashMap<(Option<String>, String), CallMeta> =
            std::collections::HashMap::new();
        let mut latest_digest: Option<String> = None;

        for event in &events_to_scan {
            match &event.payload {
                AgentSessionEventPayload::ToolCall { call } => {
                    if !matches!(
                        call.name.as_str(),
                        "read_file" | "write_file" | "edit_file" | "apply_patch"
                    ) {
                        continue;
                    }
                    let call_target = call.target.as_ref();
                    let call_target_id = call_target
                        .map(|t| t.target_id.clone())
                        .unwrap_or_else(|| target.target_id.clone());
                    let call_root = call_target.and_then(|t| {
                        t.root_path
                            .as_deref()
                            .or(t.cwd.as_deref())
                            .map(str::to_string)
                    });
                    let call_scope = call
                        .arguments
                        .get("fileScope")
                        .and_then(Value::as_str)
                        .unwrap_or("workspace")
                        .to_string();
                    let call_path = call
                        .arguments
                        .get("path")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    calls.insert(
                        (event.step_id.clone(), call.call_id.clone()),
                        CallMeta {
                            target_id: call_target_id,
                            file_root: call_root,
                            file_scope: call_scope,
                            path: call_path,
                        },
                    );
                }
                AgentSessionEventPayload::ToolResult {
                    call_id,
                    name,
                    status: AgentToolResultStatus::Completed,
                    data: Some(data),
                    ..
                } if matches!(
                    name.as_str(),
                    "read_file" | "write_file" | "edit_file" | "apply_patch"
                ) =>
                {
                    let Some(meta) = calls.get(&(event.step_id.clone(), call_id.clone())) else {
                        continue;
                    };
                    if meta.target_id != target.target_id || meta.file_scope != file_scope {
                        continue;
                    }
                    if meta.file_root.as_deref() != target_root {
                        continue;
                    }
                    let (result_path, digest) = match name.as_str() {
                        "read_file" => (
                            data.get("path").and_then(Value::as_str),
                            data.get("sha256").and_then(Value::as_str),
                        ),
                        "write_file" => (
                            data.get("path").and_then(Value::as_str),
                            data.get("afterSha256").and_then(Value::as_str),
                        ),
                        "edit_file" | "apply_patch" => {
                            let file_entry = data
                                .get("files")
                                .and_then(Value::as_array)
                                .and_then(|files| files.first());
                            (
                                file_entry
                                    .and_then(|item| item.get("path"))
                                    .and_then(Value::as_str),
                                file_entry
                                    .and_then(|item| item.get("afterSha256"))
                                    .and_then(Value::as_str),
                            )
                        }
                        _ => (None, None),
                    };
                    let Some(digest) = digest.filter(|value| {
                        value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
                    }) else {
                        continue;
                    };
                    let matches_call_path = meta.path.as_deref().is_some_and(|path| {
                        normalize_observed_file_key(path, target_root) == expected_key
                    });
                    let matches_result_path = result_path.is_some_and(|path| {
                        normalize_observed_file_key(path, target_root) == expected_key
                    });
                    if matches_call_path || matches_result_path {
                        latest_digest = Some(digest.to_string());
                    }
                }
                _ => {}
            }
        }
        Ok(latest_digest)
    }

    fn process_prepared(
        &self,
        entry: &Arc<AgentEntry>,
        request: NativeToolRequest,
        preparation: NativeToolPreparation,
        remaining_calls: Vec<ModelToolCall>,
    ) -> Result<ToolPipelineSettlement, String> {
        debug_assert!(preparation.requires_approval);
        let waiting_turn_id = request.turn_id.clone();
        if !self.has_unadmitted_call(&request, &preparation.call)? {
            self.sessions.append(
                &request.session_id,
                Some(request.turn_id.clone()),
                Some(request.step_id.clone()),
                AgentSessionEventPayload::ToolCall {
                    call: preparation.call.clone(),
                },
            )?;
        }
        let approval_id = format!("approval-{}", Uuid::new_v4().simple());
        self.sessions.append_batch(
            &request.session_id,
            vec![
                AgentScopedPayload {
                    turn_id: Some(request.turn_id.clone()),
                    step_id: Some(request.step_id.clone()),
                    payload: AgentSessionEventPayload::ToolApproval {
                        request_id: request.request_id.clone(),
                        call_id: request.model_call.call_id.clone(),
                        approval_id: Some(approval_id.clone()),
                        status: AgentToolApprovalStatus::Requested,
                        risk: preparation.call.effect,
                        reason: Some("nativePolicyRequiresApproval".into()),
                        expires_at_unix_ms: Some(preparation.expires_at_unix_ms),
                        prompt: Some(preparation.prompt.clone()),
                    },
                },
                AgentScopedPayload {
                    turn_id: Some(request.turn_id.clone()),
                    step_id: Some(request.step_id.clone()),
                    payload: AgentSessionEventPayload::StepEnd {
                        reason: "waitingForTool".into(),
                    },
                },
                AgentScopedPayload {
                    turn_id: None,
                    step_id: None,
                    payload: AgentSessionEventPayload::AgentStatus {
                        status: AgentSessionStatus::Waiting,
                        reason: Some("toolApprovalPending".into()),
                    },
                },
            ],
        )?;
        self.pending
            .lock()
            .map_err(|_| "Native approval registry is unavailable".to_string())?
            .insert(
                approval_key(
                    &request.session_id,
                    &request.step_id,
                    &request.model_call.call_id,
                ),
                PendingTool {
                    _lease: Arc::new(PreparedLease::new(self.native.clone(), &preparation.token)),
                    request,
                    preparation,
                    approval_id,
                    remaining_calls,
                    status: PendingStatus::Requested,
                },
            );
        self.changed.notify_waiters();
        entry.set_scope(Some(AgentActiveScope {
            turn_id: waiting_turn_id,
            step_id: None,
        }))?;
        entry.set_phase(AgentLifecyclePhase::Waiting)?;
        Ok(ToolPipelineSettlement::Waiting)
    }

    fn append_auto_approved_call(
        &self,
        request: &NativeToolRequest,
        preparation: &NativeToolPreparation,
    ) -> Result<(), String> {
        let existing = self.has_unadmitted_call(request, &preparation.call)?;
        let mut payloads = vec![AgentScopedPayload {
            turn_id: Some(request.turn_id.clone()),
            step_id: Some(request.step_id.clone()),
            payload: AgentSessionEventPayload::ToolCall {
                call: preparation.call.clone(),
            },
        }];
        if existing {
            payloads.clear();
        }
        payloads.push(AgentScopedPayload {
            turn_id: Some(request.turn_id.clone()),
            step_id: Some(request.step_id.clone()),
            payload: AgentSessionEventPayload::ToolApproval {
                request_id: request.request_id.clone(),
                call_id: request.model_call.call_id.clone(),
                approval_id: None,
                status: AgentToolApprovalStatus::Approved,
                risk: preparation.call.effect,
                reason: Some("nativePolicyAutoApproved".into()),
                expires_at_unix_ms: Some(preparation.expires_at_unix_ms),
                prompt: None,
            },
        });
        self.sessions.append_batch(&request.session_id, payloads)?;
        Ok(())
    }

    /// A crash can leave the Call line without its following authorization.
    /// Re-prepare with current policy and reuse only the exact frozen call.
    fn has_unadmitted_call(
        &self,
        request: &NativeToolRequest,
        prepared: &RecordedToolCall,
    ) -> Result<bool, String> {
        self.sessions.read_events(&request.session_id, |events| {
            let mut found = false;
            for event in events
                .iter()
                .filter(|e| e.step_id.as_ref() == Some(&request.step_id))
            {
                match &event.payload {
                    AgentSessionEventPayload::ToolCall { call }
                        if call.call_id == prepared.call_id =>
                    {
                        if call != prepared {
                            return Err("Recovered native call drifted before authorization".into());
                        }
                        found = true;
                    }
                    AgentSessionEventPayload::ToolApproval { call_id, .. }
                    | AgentSessionEventPayload::ToolExecution { call_id, .. }
                    | AgentSessionEventPayload::ToolResult { call_id, .. }
                        if call_id == &prepared.call_id =>
                    {
                        return Err(
                            "Native call already admitted; use its recovery boundary".into()
                        );
                    }
                    _ => {}
                }
            }
            Ok(found)
        })?
    }

    fn append_execution_dispatch(
        &self,
        request: &NativeToolRequest,
        preparation: &NativeToolPreparation,
    ) -> Result<(), String> {
        self.sessions.read_events(&request.session_id, |events| {
            super::user_questions::check_target(events, &request.turn_id, &request.target)?;
            super::user_questions::check_queue(events, &request.step_id, &request.model_call)?;
            super::user_questions::check_call(events, &request.turn_id, &request.model_call, 1)
        })??;
        self.ensure_execution_effect(
            &request.session_id,
            preparation
                .call
                .effect
                .unwrap_or(AgentSessionEffect::Unknown),
        )?;
        self.sessions.append(
            &request.session_id,
            Some(request.turn_id.clone()),
            Some(request.step_id.clone()),
            AgentSessionEventPayload::ToolExecution {
                call_id: request.model_call.call_id.clone(),
                status: AgentToolExecutionStatus::Dispatched,
                idempotency: match preparation.idempotency {
                    NativeToolIdempotency::Yes => "yes",
                    NativeToolIdempotency::No => "no",
                    NativeToolIdempotency::Conditional => "conditional",
                }
                .into(),
            },
        )?;
        Ok(())
    }

    fn commit_prepare_failure(
        &self,
        request: &NativeToolRequest,
        reason: &str,
    ) -> Result<ToolPipelineSettlement, String> {
        let ephemeral = reason.starts_with("ephemeralInputUnavailable:");
        let repeated = ephemeral
            && has_ephemeral_input_rejection(
                &self.sessions.all_events(&request.session_id)?,
                &request.turn_id,
            );
        let call = RecordedToolCall {
            call_id: request.model_call.call_id.clone(),
            provider_call_id: request.model_call.provider_call_id.clone(),
            name: request.model_call.name.clone(),
            native_name: None,
            arguments: request.model_call.arguments.clone(),
            title: None,
            effect: Some(AgentSessionEffect::Unknown),
            target: Some(request.target.clone()),
        };
        self.sessions.append_batch(
            &request.session_id,
            vec![
                AgentScopedPayload {
                    turn_id: Some(request.turn_id.clone()),
                    step_id: Some(request.step_id.clone()),
                    payload: AgentSessionEventPayload::ToolCall { call },
                },
                AgentScopedPayload {
                    turn_id: Some(request.turn_id.clone()),
                    step_id: Some(request.step_id.clone()),
                    payload: AgentSessionEventPayload::ToolResult {
                        call_id: request.model_call.call_id.clone(),
                        name: request.model_call.name.clone(),
                        status: AgentToolResultStatus::Rejected,
                        summary: if repeated { EPHEMERAL_INPUT_RECOVERY_REQUIRED } else { reason }.to_string(),
                        data: if super::terminal_execution_needs_user_action(reason) {
                            Some(serde_json::json!({
                                "executed": false,
                                "retryable": false,
                                "recoveryAction": if reason.starts_with("TERMINAL_DIRECT_REQUIRED") { "selectDirect" } else { "reconnectTerminal" },
                            }))
                        } else if reason == super::recovery::UNKNOWN_EXECUTION_WRITE_BLOCKED {
                            Some(serde_json::json!({
                                "code": "EXECUTION_OUTCOME_UNKNOWN",
                                "phase": "preparation",
                                "execution": "notStarted",
                                "executed": false,
                                "retryable": false,
                                "recoveryAction": "useReadOnlyInspectionOrAskUser",
                            }))
                        } else if ephemeral { Some(serde_json::json!({
                            "code": "ephemeralInputUnavailable",
                            "executed": false,
                            "retryable": false,
                            "recoveryAction": if repeated { "requestUserInput" } else { "readCurrentStateAndReconstructInput" },
                        })) } else if is_native_policy_denial(reason) { Some(serde_json::json!({
                            "code": "TOOL_PREPARATION_REJECTED",
                            "phase": "preparation",
                            "execution": "notStarted",
                            "executed": false,
                            "retryable": false,
                            "policyDenied": true,
                            "recoveryAction": "doNotRetryPolicyDeniedAction",
                        })) } else { Some(serde_json::json!({
                            "code": "TOOL_PREPARATION_REJECTED",
                            "phase": "preparation",
                            "execution": "notStarted",
                            "executed": false,
                            "retryable": false,
                            "recoveryAction": "inspectErrorAndCorrectRequest",
                            "inputSchema": super::model_tools::model_tools_with_terminal_interaction(true).into_iter()
                                .chain(super::model_tools::vim_model_tools())
                                .find(|tool| tool.name == request.model_call.name)
                                .map(|tool| tool.input_schema),
                        })) },
                        duration_ms: None,
                        evidence_refs: Vec::new(),
                    },
                },
            ],
        )?;
        if repeated {
            return Err(EPHEMERAL_INPUT_RECOVERY_REQUIRED.into());
        }
        if is_terminal_call_blocked(reason) {
            return Err(reason.into());
        }
        Ok(ToolPipelineSettlement::Completed)
    }

    fn commit_not_started(&self, request: &NativeToolRequest, reason: &str) -> Result<(), String> {
        self.commit_not_started_call(
            &request.session_id,
            &request.turn_id,
            &request.step_id,
            &request.model_call,
            Some(request.target.clone()),
            reason,
        )
    }

    pub(super) fn commit_not_started_call(
        &self,
        session_id: &str,
        turn_id: &str,
        step_id: &str,
        model_call: &ModelToolCall,
        target: Option<AgentSessionTarget>,
        reason: &str,
    ) -> Result<(), String> {
        self.sessions.append_batch(session_id, vec![
            AgentScopedPayload {
                turn_id: Some(turn_id.to_string()), step_id: Some(step_id.to_string()),
                payload: AgentSessionEventPayload::ToolCall {
                    call: RecordedToolCall {
                        call_id: model_call.call_id.clone(),
                        provider_call_id: model_call.provider_call_id.clone(),
                        name: model_call.name.clone(), native_name: None,
                        arguments: model_call.arguments.clone(), title: None,
                        effect: Some(AgentSessionEffect::Unknown), target,
                    },
                },
            },
            AgentScopedPayload {
                turn_id: Some(turn_id.to_string()), step_id: Some(step_id.to_string()),
                payload: AgentSessionEventPayload::ToolResult {
                    call_id: model_call.call_id.clone(), name: model_call.name.clone(),
                    status: AgentToolResultStatus::Rejected,
                    summary: format!("Tool not started: {reason}"),
                    data: Some(serde_json::json!({"schedulerAdmission": "notStarted", "reason": reason})),
                    duration_ms: None, evidence_refs: Vec::new(),
                },
            },
        ])?;
        Ok(())
    }

    fn validate_preparation(
        &self,
        request: &NativeToolRequest,
        preparation: &NativeToolPreparation,
    ) -> Result<(), String> {
        let call = &preparation.call;
        if call.call_id != request.model_call.call_id
            || call.provider_call_id != request.model_call.provider_call_id
            || call.name != request.model_call.name
            || call.native_name.as_deref().is_none_or(str::is_empty)
            || call.target.as_ref() != Some(&request.target)
            || call.effect.is_none()
            || preparation.expires_at_unix_ms <= current_unix_ms()
            || preparation.parallel
                && (!matches!(
                    call.effect,
                    Some(AgentSessionEffect::ReadOnly | AgentSessionEffect::SensitiveRead)
                ) || preparation.idempotency != NativeToolIdempotency::Yes
                    || preparation.exclusive)
        {
            return Err("Native tool preparation violated its frozen contract".into());
        }
        Ok(())
    }

    fn runner_dispatch_journal(
        &self,
        entry: &Arc<AgentEntry>,
        request: &NativeToolRequest,
        preparation: &NativeToolPreparation,
    ) -> Option<RunnerDispatchJournal> {
        requires_runner_dispatch_journal(preparation).then(|| {
            let pipeline = self.clone();
            let entry = entry.clone();
            let request = request.clone();
            let preparation = preparation.clone();
            Box::new(move |dispatch: &mut dyn FnMut() -> Result<(), String>| {
                entry
                    .with_input_admission(|| {
                        pipeline.append_execution_dispatch(&request, &preparation)?;
                        dispatch()
                    })?
                    .ok_or_else(|| "Agent Session is stopping".into())
            }) as RunnerDispatchJournal
        })
    }

    async fn execute_native(
        &self,
        entry: &Arc<AgentEntry>,
        request: &NativeToolRequest,
        preparation: &NativeToolPreparation,
        approved: bool,
    ) -> Result<Result<NativeToolResult, String>, String> {
        let native = Arc::clone(&self.native);
        let token = preparation.token.clone();
        let lease = PreparedLease::new(native.clone(), &token);
        let journal = self.runner_dispatch_journal(entry, request, preparation);
        let cancellation = entry.tool_cancellation()?;
        tokio::task::spawn_blocking(move || {
            let _lease = lease;
            native.execute_with_runner_journal(&token, approved, cancellation, journal)
        })
        .await
        .map_err(|error| format!("Native tool worker failed: {error}"))
    }

    fn build_cancelled_sandbox_approval(
        &self,
        request: &NativeToolRequest,
        preparation: &NativeToolPreparation,
        result: &mut NativeToolResult,
    ) -> Result<Option<AgentScopedPayload>, String> {
        if preparation.call.native_name.as_deref() != Some("exec_command")
            || !matches!(
                preparation.call.arguments["sandboxExecutor"].as_str(),
                Some("macNono" | "nonoMacAcceptance" | "windowsAppContainer")
            )
        {
            return Ok(None);
        }
        let events = self.sessions.all_events(&request.session_id)?;
        let mut approval = None;
        let mut dispatched = false;
        for event in events
            .iter()
            .filter(|item| item.step_id.as_ref() == Some(&request.step_id))
        {
            match &event.payload {
                AgentSessionEventPayload::ToolApproval {
                    call_id,
                    approval_id,
                    status,
                    ..
                } if call_id == &result.call_id => {
                    approval =
                        (*status == AgentToolApprovalStatus::Approved).then(|| approval_id.clone());
                }
                AgentSessionEventPayload::ToolExecution { call_id, .. }
                    if call_id == &result.call_id =>
                {
                    dispatched = true;
                }
                _ => {}
            }
        }
        Ok(approval.filter(|_| !dispatched).map(|approval_id| {
            result.status = AgentToolResultStatus::Cancelled;
            result.data = Some(serde_json::json!({
                "sandbox": preparation.call.arguments["sandboxExecutor"],
                "started": false,
            }));
            AgentScopedPayload {
                turn_id: Some(request.turn_id.clone()),
                step_id: Some(request.step_id.clone()),
                payload: AgentSessionEventPayload::ToolApproval {
                    request_id: request.request_id.clone(),
                    call_id: result.call_id.clone(),
                    approval_id,
                    status: AgentToolApprovalStatus::Cancelled,
                    risk: preparation.call.effect,
                    reason: Some(result.summary.clone()),
                    expires_at_unix_ms: Some(preparation.expires_at_unix_ms),
                    prompt: None,
                },
            }
        }))
    }

    fn offload_oversized_tool_result(
        &self,
        request: &NativeToolRequest,
        result: &mut NativeToolResult,
    ) -> Result<Option<super::AgentArtifactMetadata>, String> {
        let Some(data) = result.data.as_ref() else {
            return Ok(None);
        };
        let data_size = serde_json::to_vec(data)
            .map_err(|error| format!("Failed to measure native tool result: {error}"))?
            .len();
        let complete_skill = request.model_call.name == super::skills::SKILL_TOOL;
        if complete_skill {
            let loaded: super::skills::LoadedSkill = serde_json::from_value(data.clone())
                .map_err(|e| format!("Invalid complete Skill result: {e}"))?;
            loaded.validate()?;
            super::skills::unchanged_by_redaction(&loaded)?;
        }
        let inline_result_read = request.model_call.name == super::tool_output::READ_TOOL_RESULT;
        if data_size > MAX_INLINE_TOOL_DATA_BYTES && !complete_skill && !inline_result_read {
            let artifact = self.artifacts.store_json(
                &request.session_id,
                "tool-result",
                &format!("Output for {}", request.model_call.name),
                data,
            )?;
            result.data = Some(super::tool_output::result_reference(data, &artifact, 512));
            return Ok(Some(artifact));
        }
        Ok(None)
    }

    fn finish_native(
        &self,
        request: &NativeToolRequest,
        preparation: &NativeToolPreparation,
        result: Result<Result<NativeToolResult, String>, String>,
    ) -> Result<AgentToolResultStatus, String> {
        let result = result?;
        let mut result = result.unwrap_or_else(|error| NativeToolResult {
            call_id: request.model_call.call_id.clone(),
            native_name: preparation.call.native_name.clone().unwrap_or_default(),
            target_id: request.target.target_id.clone(),
            effect: preparation
                .call
                .effect
                .unwrap_or(AgentSessionEffect::Unknown),
            status: AgentToolResultStatus::Failed,
            summary: error,
            data: None,
            duration_ms: None,
            evidence_refs: Vec::new(),
            artifacts: Vec::new(),
        });
        if result.call_id != request.model_call.call_id
            || Some(result.native_name.as_str()) != preparation.call.native_name.as_deref()
            || result.target_id != request.target.target_id
            || Some(result.effect) != preparation.call.effect
            || result.summary.trim().is_empty()
        {
            result = NativeToolResult {
                call_id: request.model_call.call_id.clone(),
                native_name: preparation.call.native_name.clone().unwrap_or_default(),
                target_id: request.target.target_id.clone(),
                effect: preparation
                    .call
                    .effect
                    .unwrap_or(AgentSessionEffect::Unknown),
                status: AgentToolResultStatus::Failed,
                summary: "Native result evidence did not match the frozen call".into(),
                data: None,
                duration_ms: None,
                evidence_refs: Vec::new(),
                artifacts: Vec::new(),
            };
        }
        let cancelled_sandbox_approval =
            self.build_cancelled_sandbox_approval(request, preparation, &mut result)?;
        let terminal_call_failure = (result.status == AgentToolResultStatus::Failed
            && is_terminal_call_blocked(&result.summary))
        .then(|| result.summary.clone());
        let ephemeral_terminal_content = split_terminal_observation_for_persistence(
            &request.model_call.name,
            result.status,
            &result.summary,
            &mut result.data,
        )?;
        let stored_data_artifact = self.offload_oversized_tool_result(request, &mut result)?;
        let hook_context = AgentAfterToolContext {
            session_id: request.session_id.clone(),
            task_id: request.task_id.clone(),
            turn_id: request.turn_id.clone(),
            step_id: request.step_id.clone(),
            request_id: request.request_id.clone(),
            call_id: request.model_call.call_id.clone(),
            name: request.model_call.name.clone(),
            effect: result.effect,
            target: request.target.clone(),
            status: result.status,
            summary: result.summary.clone(),
        };
        let decisions = if result.status == AgentToolResultStatus::Completed {
            self.hooks.after_tool(&hook_context)
        } else {
            self.hooks.tool_failed(&hook_context)
        };
        let decisions = decisions.map_err(|error| format!("toolLifecycleHookFailed: {error}"))?;
        let mut payloads = stored_data_artifact
            .iter()
            .map(|artifact| AgentScopedPayload {
                turn_id: Some(request.turn_id.clone()),
                step_id: Some(request.step_id.clone()),
                payload: AgentSessionEventPayload::ContextArtifact {
                    artifact_id: artifact.artifact_id.clone(),
                    kind: artifact.kind.clone(),
                    title: artifact.title.clone(),
                    size_bytes: Some(artifact.size_bytes),
                    media_type: Some(artifact.media_type.clone()),
                    sha256: Some(artifact.sha256.clone()),
                    sensitivity: Some(artifact.sensitivity),
                },
            })
            .chain(result.artifacts.iter().map(|artifact| AgentScopedPayload {
                turn_id: Some(request.turn_id.clone()),
                step_id: Some(request.step_id.clone()),
                payload: AgentSessionEventPayload::ContextArtifact {
                    artifact_id: artifact.artifact_id.clone(),
                    kind: artifact.kind.clone(),
                    title: artifact.title.clone(),
                    size_bytes: artifact.size_bytes,
                    media_type: artifact.media_type.clone(),
                    sha256: artifact.sha256.clone(),
                    sensitivity: None,
                },
            }))
            .collect::<Vec<_>>();
        payloads.extend(cancelled_sandbox_approval);
        payloads.push(AgentScopedPayload {
            turn_id: Some(request.turn_id.clone()),
            step_id: Some(request.step_id.clone()),
            payload: AgentSessionEventPayload::ToolResult {
                call_id: request.model_call.call_id.clone(),
                name: request.model_call.name.clone(),
                status: result.status,
                summary: result.summary.clone(),
                data: result.data,
                duration_ms: result.duration_ms,
                evidence_refs: result.evidence_refs,
            },
        });
        payloads.push(AgentScopedPayload {
            turn_id: None,
            step_id: None,
            payload: AgentSessionEventPayload::TaskEvidence {
                evidence_id: format!("tool-result-{}", Uuid::new_v4().simple()),
                kind: "native-tool-result".into(),
                summary: format!("{}: {}", request.model_call.name, result.summary),
            },
        });
        for decision in decisions {
            if let AgentAfterToolDecision::AppendContext {
                message_id,
                label,
                content,
            } = decision
            {
                payloads.push(AgentScopedPayload {
                    turn_id: None,
                    step_id: None,
                    payload: AgentSessionEventPayload::InboxSpliced {
                        operation: super::AgentInboxOperation::Enqueued,
                        lane: AgentInboxLane::NextStep,
                        messages: vec![AgentInboxMessage {
                            images: Vec::new(),
                            message_id,
                            client_submission_id: None,
                            content,
                            source: AgentMessageSource::runtime(label),
                            terminal_context: None,
                        }],
                    },
                });
            }
        }
        self.sessions.append_batch(&request.session_id, payloads)?;
        let ephemeral_input = (result.status == AgentToolResultStatus::Completed
            && super::model::tool_call_arguments_are_ephemeral(
                &request.model_call.name,
                &request.model_call.arguments,
            ))
        .then(|| request.model_call.clone());
        if ephemeral_terminal_content.is_some() || ephemeral_input.is_some() {
            self.ephemeral_terminal_results
                .lock()
                .map_err(|_| "Ephemeral terminal result registry is unavailable".to_string())?
                .record(EphemeralTerminalResult {
                    session_id: request.session_id.clone(),
                    turn_id: request.turn_id.clone(),
                    call_id: request.model_call.call_id.clone(),
                    content: ephemeral_terminal_content,
                    input: ephemeral_input,
                })?;
        }
        if let Some(error) = terminal_call_failure {
            return Err(error);
        }
        Ok(result.status)
    }
}

fn is_serial_fail_fast_tool(name: &str) -> bool {
    matches!(
        name,
        "run_terminal_command"
            | "write_file"
            | "edit_file"
            | "apply_patch"
            | "trash_file"
            | "transfer_file"
            | "write_terminal_input"
            | "write_process_input"
            | "insert_vim_text"
            | "save_vim_buffer"
            | "close_vim_editor"
            | "call_mcp_tool"
    )
}

fn orchestration_effect(name: &str) -> AgentSessionEffect {
    match name {
        "inspect_child_agent" => AgentSessionEffect::ReadOnly,
        "cancel_child_agent" | "fleet_abort" => AgentSessionEffect::Destructive,
        _ => AgentSessionEffect::StateChange,
    }
}

fn approval_key(session_id: &str, step_id: &str, call_id: &str) -> String {
    format!("{session_id}\0{step_id}\0{call_id}")
}

fn current_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

fn normalize_observed_file_key(path: &str, target_root: Option<&str>) -> String {
    let normalized = path.trim().replace('\\', "/");
    let stripped_root = if let Some(root) = target_root {
        let norm_root = root.trim().replace('\\', "/");
        let norm_root = norm_root.trim_end_matches('/');
        if !norm_root.is_empty() {
            normalized
                .strip_prefix(norm_root)
                .map(|rest| rest.trim_start_matches('/').to_string())
                .unwrap_or_else(|| normalized.clone())
        } else {
            normalized
        }
    } else {
        normalized
    };
    let mut parts = Vec::new();
    for segment in stripped_root.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            parts.pop();
        } else {
            parts.push(segment);
        }
    }
    parts.join("/")
}

fn is_observation_only_blocked_tool(name: &str, terminal_recovery_required: bool) -> bool {
    matches!(
        name,
        "write_file"
            | "edit_file"
            | "apply_patch"
            | "trash_file"
            | "write_process_input"
            | "kill_process"
            | "write_terminal_input"
            | crate::terminal_vim_bridge::INSERT
            | crate::terminal_vim_bridge::SAVE
            | crate::terminal_vim_bridge::CLOSE
    ) || (terminal_recovery_required
        && matches!(
            name,
            "run_terminal_command" | super::user_questions::ACTION_TOOL_NAME
        ))
}

#[cfg(test)]
mod ephemeral_terminal_result_tests {
    use super::*;

    #[test]
    fn terminal_input_history_survives_only_in_the_current_live_turn() {
        use super::super::{
            AgentAssistantContentBlock, AgentSurfaceMessage, AgentSurfaceSnapshot,
            ModelContentBlock,
        };

        let calls = [
            ModelToolCall {
                call_id: "type-command".into(),
                provider_call_id: None,
                name: "write_terminal_input".into(),
                arguments: serde_json::json!({"inputKind": "text", "text": "cd ~"}),
            },
            ModelToolCall {
                call_id: "submit-command".into(),
                provider_call_id: None,
                name: "write_terminal_input".into(),
                arguments: serde_json::json!({"inputKind": "key", "key": "enter"}),
            },
        ];
        let mut store = EphemeralTerminalResultStore::default();
        let mut messages = Vec::new();
        for call in &calls {
            let recorded = super::super::model::recorded_tool_call(call.clone());
            assert!(recorded.arguments.get("text").is_none());
            messages.push(AgentSurfaceMessage::Assistant {
                message_id: call.call_id.clone(),
                content: vec![AgentAssistantContentBlock::ToolCall {
                    call: Box::new(recorded),
                }],
                interrupted: false,
                replay: None,
            });
            messages.push(AgentSurfaceMessage::Tool {
                call_id: call.call_id.clone(),
                name: call.name.clone(),
                status: AgentToolResultStatus::Completed,
                content: "input accepted".into(),
            });
            store
                .record(EphemeralTerminalResult {
                    session_id: "session-1".into(),
                    turn_id: "turn-1".into(),
                    call_id: call.call_id.clone(),
                    content: None,
                    input: Some(call.clone()),
                })
                .unwrap();
        }
        let surface = AgentSurfaceSnapshot {
            generation: 1,
            replaced_through_seq: None,
            messages,
        };
        let project =
            || ModelRequest::from_surface("request".into(), &surface, String::new(), Vec::new());
        let persisted = project();
        assert!(!serde_json::to_string(&persisted.messages)
            .unwrap()
            .contains("cd ~"));
        let mut live = project();
        store.apply("session-1", "turn-1", &mut live);
        for (index, expected) in calls.iter().enumerate() {
            let ModelMessage::Assistant { content, .. } = &live.messages[index * 2] else {
                panic!("assistant history missing")
            };
            let ModelContentBlock::ToolCall { call } = &content[0] else {
                panic!("input call missing")
            };
            assert_eq!(call.arguments, expected.arguments);
            assert!(
                super::super::model::reject_omitted_input_replay(&call.name, &call.arguments)
                    .is_ok()
            );
            assert!(
                matches!(&live.messages[index * 2 + 1], ModelMessage::Tool { content, .. } if content == "input accepted")
            );
        }
        for (session, turn) in [("session-2", "turn-1"), ("session-1", "turn-2")] {
            let mut isolated = project();
            store.apply(session, turn, &mut isolated);
            assert_eq!(
                serde_json::to_value(&isolated.messages).unwrap(),
                serde_json::to_value(&persisted.messages).unwrap()
            );
        }
        store.clear_session("session-1");
        assert_eq!(store.total_bytes, 0);
        let mut cleared = project();
        store.apply("session-1", "turn-1", &mut cleared);
        assert_eq!(
            serde_json::to_value(&cleared.messages).unwrap(),
            serde_json::to_value(&persisted.messages).unwrap()
        );
        assert!(!serde_json::to_string(&surface).unwrap().contains("cd ~"));
    }

    #[test]
    fn ephemeral_input_recovery_stops_repeat_and_resets_for_new_turn() {
        let root = tempfile::tempdir().unwrap();
        let sessions = AgentSessionStore::default();
        sessions.configure(root.path().to_path_buf()).unwrap();
        let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
            "kind": "local", "targetId": "local", "sessionId": "terminal",
        }))
        .unwrap();
        sessions
            .create(super::super::CreateAgentSessionRequest {
                session_id: "input-recovery".into(),
                task_id: "input-recovery-task".into(),
                goal: "Inspect current directory".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: Some(target.clone()),
                permission_mode: Some(super::super::AgentSessionPermissionMode::RequestApproval),
                execution_surface: super::super::AgentExecutionSurface::BoundTerminal,
                success_criteria: vec![],
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        let pipeline = AgentToolPipeline::new(
            Default::default(),
            sessions.clone(),
            Default::default(),
            Arc::new(NativeToolRuntimeSlot::default()),
            Default::default(),
            Default::default(),
            Default::default(),
        );
        let mut request = NativeToolRequest {
            session_id: "input-recovery".into(),
            task_id: "input-recovery-task".into(),
            goal: "Inspect current directory".into(),
            success_criteria: vec![],
            turn_id: "turn-1".into(),
            step_id: "step-1".into(),
            request_id: "request-1".into(),
            model_call: ModelToolCall {
                call_id: "call-1".into(),
                provider_call_id: None,
                name: "write_terminal_input".into(),
                arguments: serde_json::json!({"inputKind": "text", "text": "[ephemeral terminal input omitted]"}),
            },
            scratch_target: target.clone(),
            target,
            permission_mode: super::super::AgentSessionPermissionMode::RequestApproval,
            execution_surface: super::super::AgentExecutionSurface::BoundTerminal,
        };
        // The real admission guard runs before the unconfigured native runtime.
        sessions
            .append(
                &request.session_id,
                Some(request.turn_id.clone()),
                None,
                AgentSessionEventPayload::TurnStart,
            )
            .unwrap();
        let error = pipeline.prepare_native(&request).unwrap_err();
        assert!(error.starts_with("ephemeralInputUnavailable:"));
        assert_eq!(
            pipeline.commit_prepare_failure(&request, &error).unwrap(),
            ToolPipelineSettlement::Completed
        );
        request.model_call.call_id = "call-2".into();
        request.step_id = "step-2".into();
        request.model_call.name = "exec_command".into();
        request.model_call.arguments =
            serde_json::json!({"command": "[ephemeral process input omitted]"});
        let error = pipeline.prepare_native(&request).unwrap_err();
        assert!(pipeline
            .commit_prepare_failure(&request, &error)
            .unwrap_err()
            .starts_with("ephemeralInputRecoveryRequired:"));
        let events = sessions.all_events("input-recovery").unwrap();
        assert!(!events.iter().any(|event| matches!(
            event.payload,
            AgentSessionEventPayload::ToolExecution { .. }
        )));
        let results: Vec<_> = events
            .iter()
            .filter_map(|event| match &event.payload {
                AgentSessionEventPayload::ToolResult {
                    data: Some(data), ..
                } => Some(data),
                _ => None,
            })
            .collect();
        assert_eq!(results.len(), 2);
        for data in &results {
            assert_eq!(data["executed"], false);
            assert_eq!(data["retryable"], false);
        }
        assert_eq!(
            results[0]["recoveryAction"],
            "readCurrentStateAndReconstructInput"
        );
        assert_eq!(results[1]["recoveryAction"], "requestUserInput");
        // Use the production adapter and registry without issuing a model request.
        // Recovery must leave a resumable Waiting task, never a completed task.
        use crate::llm::adapter::ModelAdapterFactory;
        let provider = crate::ai::AiProviderConfig {
            model_definition: Some(crate::llm::catalog::fixture_definition(
                crate::ai::AiProviderKind::Ollama,
                32768,
            )),
            retry_policy: None,
            profile: "ollama".into(),
            id: "local".into(),
            kind: crate::ai::AiProviderKind::Ollama,
            base_url: "http://127.0.0.1:11434".into(),
            model: "llama3.2".into(),
            reasoning_effort: None,
            requires_api_key: false,
            api_key: None,
        };
        let adapter = crate::llm::registry::HttpModelAdapterFactory
            .create(provider.clone(), None)
            .unwrap();
        let handle = pipeline
            .agents
            .attach(
                sessions.clone(),
                request.session_id.clone(),
                provider,
                adapter,
            )
            .unwrap();
        let entry = handle.entry();
        sessions
            .enqueue(
                &request.session_id,
                AgentInboxLane::NextTurn,
                AgentInboxMessage {
                    message_id: "queued-before-pause".into(),
                    client_submission_id: Some("queued-before-pause".into()),
                    content: "Inspect the directory after the current task".into(),
                    source: AgentMessageSource::user(),
                    terminal_context: None,
                    images: Vec::new(),
                },
            )
            .unwrap();
        entry
            .set_scope(Some(AgentActiveScope {
                turn_id: request.turn_id.clone(),
                step_id: Some(request.step_id.clone()),
            }))
            .unwrap();
        pipeline
            .mark_ephemeral_input_failure(&entry, EPHEMERAL_INPUT_RECOVERY_REQUIRED)
            .unwrap();
        let snapshot = sessions.snapshot(&request.session_id).unwrap();
        assert_eq!(snapshot.status, AgentSessionStatus::Idle);
        assert!(!snapshot.ended);
        assert_eq!(
            snapshot.task.recovery.unwrap().status,
            AgentRecoveryStatus::None
        );
        assert_eq!(entry.phase().unwrap(), AgentLifecyclePhase::Idle);
        assert!(!sessions.has_ready_input(&request.session_id).unwrap());
        assert_eq!(snapshot.inbox.paused_ids, vec!["queued-before-pause"]);
        assert!(entry.scope().unwrap().is_none());
        assert!(sessions.all_events(&request.session_id).unwrap().iter().any(|event| matches!(
            &event.payload, AgentSessionEventPayload::TurnEnd { reason } if reason == EPHEMERAL_INPUT_RECOVERY_REQUIRED
        )));
        let reopened = AgentSessionStore::default();
        reopened.configure(root.path().to_path_buf()).unwrap();
        assert_eq!(
            reopened.snapshot(&request.session_id).unwrap().status,
            AgentSessionStatus::Idle
        );
        sessions
            .enqueue(
                &request.session_id,
                AgentInboxLane::NextTurn,
                AgentInboxMessage {
                    message_id: "clarified-input".into(),
                    client_submission_id: Some("clarified-input".into()),
                    content: "Run pwd in the current terminal".into(),
                    source: AgentMessageSource::user(),
                    terminal_context: None,
                    images: Vec::new(),
                },
            )
            .unwrap();
        assert!(sessions.has_ready_input(&request.session_id).unwrap());
        assert!(entry.try_acquire_driver().unwrap());
        entry.release_driver();
        let claimed = sessions.claim_turn(&request.session_id).unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].message_id, "clarified-input");
        request.turn_id = "turn-2".into();
        request.step_id = "step-3".into();
        request.model_call.call_id = "call-3".into();
        assert_eq!(
            pipeline.commit_prepare_failure(&request, &error).unwrap(),
            ToolPipelineSettlement::Completed
        );
    }

    #[test]
    fn terminal_screen_content_is_ephemeral_but_reaches_the_current_model_turn() {
        let mut data = Some(serde_json::json!({
            "contractVersion": 1,
            "credentialLikePrompt": false,
            "snapshot": {
                "protocolVersion": 1,
                "terminalSessionId": "terminal-1",
                "terminalGeneration": 1,
                "type": "screenSnapshot",
                "screenVersion": 2,
                "throughOutputSequence": 1,
                "rows": 1,
                "columns": 40,
                "cursor": { "row": 0, "column": 1, "visible": true },
                "activeBuffer": "primary",
                "title": "ephemeral-title",
                "content": ["ephemeral-screen-value"],
            },
        }));
        let content = split_terminal_observation_for_persistence(
            "read_terminal",
            AgentToolResultStatus::Completed,
            "screen observed",
            &mut data,
        )
        .unwrap()
        .unwrap();
        let durable = serde_json::to_string(&data).unwrap();
        assert!(!durable.contains("ephemeral-screen-value"));
        assert!(!durable.contains("ephemeral-title"));
        assert!(durable.contains("contentPersisted"));

        let mut store = EphemeralTerminalResultStore::default();
        store
            .record(EphemeralTerminalResult {
                session_id: "session-1".into(),
                turn_id: "turn-1".into(),
                call_id: "call-1".into(),
                content: Some(content),
                input: None,
            })
            .unwrap();
        let mut request = ModelRequest {
            request_id: "request-1".into(),
            surface_generation: 0,
            system_prompt: String::new(),
            messages: vec![ModelMessage::Tool {
                call_id: "call-1".into(),
                provider_call_id: None,
                name: "read_terminal".into(),
                content: durable,
            }],
            tools: Vec::new(),
            tool_choice: Default::default(),
            prompt_cache_key: None,
            ephemeral_tail_messages: 0,
        };
        store.apply("session-1", "turn-1", &mut request);
        let ModelMessage::Tool { content, .. } = &request.messages[0] else {
            panic!("expected tool result");
        };
        assert!(content.contains("ephemeral-screen-value"));
        store.clear_session("session-1");
        assert_eq!(store.total_bytes, 0);
        assert!(store.entries.is_empty());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_production_sandbox_requires_runner_dispatch_journal() {
        let preparation = NativeToolPreparation {
            token: "tok-mac-nono".into(),
            call: RecordedToolCall {
                call_id: "call-1".into(),
                provider_call_id: None,
                name: "exec_command".into(),
                native_name: Some("exec_command".into()),
                arguments: serde_json::json!({
                    "command": "echo hi",
                    "sandboxExecutor": crate::agent_runtime::native::mac_sandbox::EXECUTOR,
                }),
                title: Some("exec_command".into()),
                effect: Some(AgentSessionEffect::ReadOnly),
                target: None,
            },
            requires_approval: false,
            prompt: "run".into(),
            expires_at_unix_ms: 0,
            idempotency: NativeToolIdempotency::No,
            parallel: false,
            exclusive: false,
        };
        assert!(requires_runner_dispatch_journal(&preparation));

        let mut file_preparation = preparation;
        file_preparation.call.name = "list_directory".into();
        file_preparation.call.native_name = Some("list_directory".into());
        assert!(!requires_runner_dispatch_journal(&file_preparation));
    }

    #[test]
    fn native_tool_runtime_slot_forwards_prepare_with_approved_call() {
        struct RecordingSlotRuntime {
            saw_approved: std::sync::atomic::AtomicBool,
        }
        impl NativeToolRuntime for RecordingSlotRuntime {
            fn prepare(&self, request: NativeToolRequest) -> Result<NativeToolPreparation, String> {
                self.prepare_with_approved_call(request, None)
            }
            fn prepare_with_approved_call(
                &self,
                request: NativeToolRequest,
                approved_call: Option<&RecordedToolCall>,
            ) -> Result<NativeToolPreparation, String> {
                if approved_call.is_some() {
                    self.saw_approved
                        .store(true, std::sync::atomic::Ordering::Release);
                }
                Ok(NativeToolPreparation {
                    token: "tok-1".into(),
                    call: RecordedToolCall {
                        call_id: request.model_call.call_id,
                        provider_call_id: None,
                        name: request.model_call.name,
                        native_name: Some("exec_command".into()),
                        arguments: request.model_call.arguments,
                        title: None,
                        effect: Some(AgentSessionEffect::ReadOnly),
                        target: Some(request.target),
                    },
                    requires_approval: false,
                    prompt: String::new(),
                    expires_at_unix_ms: 0,
                    idempotency: NativeToolIdempotency::Yes,
                    parallel: false,
                    exclusive: false,
                })
            }
            fn execute(
                &self,
                _token: &str,
                _approved: bool,
                _cancellation: CancellationToken,
            ) -> Result<NativeToolResult, String> {
                unreachable!()
            }
            fn abandon(&self, _token: &str) {}
        }

        let inner = Arc::new(RecordingSlotRuntime {
            saw_approved: std::sync::atomic::AtomicBool::new(false),
        });
        let slot = NativeToolRuntimeSlot::default();
        let dyn_inner: Arc<dyn NativeToolRuntime> = inner.clone();
        slot.install(dyn_inner).unwrap();
        let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
            "kind": "local",
            "targetId": "local-1",
            "sessionId": "term-1",
            "cwd": "/tmp"
        }))
        .unwrap();
        let approved = RecordedToolCall {
            call_id: "call-1".into(),
            provider_call_id: None,
            name: "exec_command".into(),
            native_name: Some("exec_command".into()),
            arguments: serde_json::json!({"command": "pwd", "cwd": "/tmp"}),
            title: None,
            effect: Some(AgentSessionEffect::ReadOnly),
            target: Some(target.clone()),
        };
        let request = NativeToolRequest {
            session_id: "session-1".into(),
            task_id: "task-1".into(),
            goal: "check".into(),
            success_criteria: Vec::new(),
            turn_id: "turn-1".into(),
            step_id: "step-1".into(),
            request_id: "req-1".into(),
            model_call: ModelToolCall {
                call_id: "call-1".into(),
                provider_call_id: None,
                name: "exec_command".into(),
                arguments: serde_json::json!({"command": "pwd"}),
            },
            scratch_target: target.clone(),
            target,
            permission_mode: crate::agent_runtime::AgentSessionPermissionMode::RequestApproval,
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
        };
        slot.prepare_with_approved_call(request, Some(&approved))
            .unwrap();
        assert!(inner
            .saw_approved
            .load(std::sync::atomic::Ordering::Acquire));
    }

    #[test]
    fn approval_rejection_reason_normalizes_and_bounds_user_notes() {
        assert_eq!(
            format_approval_rejection_reason(None).unwrap(),
            "Native approval was rejected"
        );
        assert_eq!(
            format_approval_rejection_reason(Some("   ")).unwrap(),
            "Native approval was rejected"
        );
        assert_eq!(
            format_approval_rejection_reason(Some("  use --dry-run first  ")).unwrap(),
            "Native approval was rejected: use --dry-run first"
        );
        let oversized = "a".repeat(MAX_APPROVAL_REJECTION_REASON_BYTES + 1);
        assert!(format_approval_rejection_reason(Some(&oversized)).is_err());

        let without_reason: AgentToolDecisionInput = serde_json::from_value(serde_json::json!({
            "sessionId": "s",
            "turnId": "t",
            "stepId": "st",
            "requestId": "r",
            "callId": "c",
            "approvalId": "a"
        }))
        .unwrap();
        assert_eq!(without_reason.reason, None);

        let with_reason: AgentToolDecisionInput = serde_json::from_value(serde_json::json!({
            "sessionId": "s",
            "turnId": "t",
            "stepId": "st",
            "requestId": "r",
            "callId": "c",
            "approvalId": "a",
            "reason": "check config first"
        }))
        .unwrap();
        assert_eq!(with_reason.reason.as_deref(), Some("check config first"));
    }

    #[tokio::test]
    async fn parallel_one_shot_spawns_overlap_and_preserve_result_order() {
        struct BarrierOrchestration {
            barrier: Arc<tokio::sync::Barrier>,
        }

        #[async_trait]
        impl OrchestrationToolRuntime for BarrierOrchestration {
            async fn execute(
                &self,
                request: OrchestrationToolRequest,
                _cancellation: CancellationToken,
            ) -> Result<OrchestrationToolResult, String> {
                self.barrier.wait().await;
                Ok(OrchestrationToolResult {
                    status: AgentToolResultStatus::Completed,
                    summary: format!("done {}", request.call.call_id),
                    data: Some(serde_json::json!({ "callId": request.call.call_id })),
                    evidence_refs: Vec::new(),
                    result_committed: false,
                })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let sessions = AgentSessionStore::default();
        sessions.configure(dir.path().to_path_buf()).unwrap();
        let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
            "kind": "local",
            "targetId": "local-1",
            "sessionId": "terminal-1",
            "cwd": dir.path().to_string_lossy().to_string(),
        }))
        .unwrap();
        sessions
            .create(super::super::CreateAgentSessionRequest {
                session_id: "parent-parallel".into(),
                task_id: "task-parallel".into(),
                goal: "parallel spawn test".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: Some(target),
                permission_mode: Some(super::super::AgentSessionPermissionMode::Operator),
                execution_surface: super::super::AgentExecutionSurface::Direct,
                success_criteria: vec![],
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        let registry = super::super::AgentRegistry::default();
        let provider: crate::ai::AiProviderConfig = serde_json::from_value(serde_json::json!({
            "profile": "ollama",
            "id": "ollama",
            "kind": "ollama",
            "baseUrl": "http://127.0.0.1:11434",
            "model": "qwen3.8",
            "requiresApiKey": false,
        }))
        .unwrap();
        use crate::llm::adapter::ModelAdapterFactory;
        let adapter = crate::llm::registry::HttpModelAdapterFactory
            .create(provider.clone(), None)
            .unwrap();
        let _handle = registry
            .attach(
                sessions.clone(),
                "parent-parallel".into(),
                provider,
                adapter,
            )
            .unwrap();
        let entry = registry.get("parent-parallel").unwrap().unwrap();
        let orchestration_impl: Arc<dyn OrchestrationToolRuntime> =
            Arc::new(BarrierOrchestration {
                barrier: Arc::new(tokio::sync::Barrier::new(2)),
            });
        let orchestration = OrchestrationToolRuntimeSlot::default();
        *orchestration.inner.lock().unwrap() = Some(Arc::downgrade(&orchestration_impl));
        let pipeline = AgentToolPipeline::new(
            registry,
            sessions.clone(),
            Default::default(),
            Arc::new(NativeToolRuntimeSlot::default()),
            Default::default(),
            orchestration,
            Default::default(),
        );
        let calls = vec![
            ModelToolCall {
                call_id: "spawn-1".into(),
                provider_call_id: None,
                name: "spawn_one_shot_agent".into(),
                arguments: serde_json::json!({ "goal": "a" }),
            },
            ModelToolCall {
                call_id: "spawn-2".into(),
                provider_call_id: None,
                name: "spawn_one_shot_agent".into(),
                arguments: serde_json::json!({ "goal": "b" }),
            },
        ];

        let settlement = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            pipeline.process_model_calls(&entry, "turn-1", "step-1", "req-1", calls),
        )
        .await
        .expect("two spawn_one_shot_agent calls must execute concurrently without deadlock")
        .unwrap();
        assert!(matches!(settlement, ToolPipelineSettlement::Completed));

        let events = sessions.all_events("parent-parallel").unwrap();
        let results: Vec<String> = events
            .iter()
            .filter_map(|event| match &event.payload {
                AgentSessionEventPayload::ToolResult { call_id, .. } => Some(call_id.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(results, vec!["spawn-1", "spawn-2"]);
    }

    #[tokio::test]
    async fn read_tool_result_default_page_stays_inline_without_chaining_artifacts() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = AgentSessionStore::default();
        sessions.configure(dir.path().to_path_buf()).unwrap();
        let artifacts = AgentArtifactStore::default();
        artifacts.configure(dir.path()).unwrap();
        let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
            "kind": "local",
            "targetId": "local-1",
            "sessionId": "terminal-1",
            "cwd": dir.path().to_string_lossy().to_string(),
        }))
        .unwrap();
        sessions
            .create(super::super::CreateAgentSessionRequest {
                session_id: "result-read-inline".into(),
                task_id: "task-result-read".into(),
                goal: "read stored tool result without re-offloading".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: Some(target),
                permission_mode: Some(super::super::AgentSessionPermissionMode::Operator),
                execution_surface: super::super::AgentExecutionSurface::Direct,
                success_criteria: vec![],
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        let large_text = "\"vimrc line\"\n".repeat(3000);
        let stored = artifacts
            .store_json(
                "result-read-inline",
                "tool-result",
                "Output for read_file",
                &serde_json::json!({ "path": "/root/.vimrc", "content": large_text }),
            )
            .unwrap();
        super::super::tool_output::publish_artifact(
            &sessions,
            "result-read-inline",
            "turn-1",
            "step-1",
            &stored,
        )
        .unwrap();

        let registry = super::super::AgentRegistry::default();
        let provider: crate::ai::AiProviderConfig = serde_json::from_value(serde_json::json!({
            "profile": "ollama",
            "id": "ollama",
            "kind": "ollama",
            "baseUrl": "http://127.0.0.1:11434",
            "model": "qwen3.8",
            "requiresApiKey": false,
        }))
        .unwrap();
        use crate::llm::adapter::ModelAdapterFactory;
        let adapter = crate::llm::registry::HttpModelAdapterFactory
            .create(provider.clone(), None)
            .unwrap();
        let _handle = registry
            .attach(
                sessions.clone(),
                "result-read-inline".into(),
                provider,
                adapter,
            )
            .unwrap();
        let entry = registry.get("result-read-inline").unwrap().unwrap();
        let pipeline = AgentToolPipeline::new(
            registry,
            sessions.clone(),
            Default::default(),
            Arc::new(NativeToolRuntimeSlot::default()),
            artifacts,
            OrchestrationToolRuntimeSlot::default(),
            Default::default(),
        );
        let calls = vec![ModelToolCall {
            call_id: "read-page-1".into(),
            provider_call_id: None,
            name: super::super::tool_output::READ_TOOL_RESULT.into(),
            arguments: serde_json::json!({ "artifactId": stored.artifact_id }),
        }];

        let settlement = pipeline
            .process_model_calls(&entry, "turn-1", "step-2", "req-2", calls)
            .await
            .unwrap();
        assert!(matches!(settlement, ToolPipelineSettlement::Completed));

        let events = sessions.all_events("result-read-inline").unwrap();
        let artifact_events: Vec<&str> = events
            .iter()
            .filter_map(|event| match &event.payload {
                AgentSessionEventPayload::ContextArtifact { artifact_id, .. } => {
                    Some(artifact_id.as_str())
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            artifact_events,
            vec![stored.artifact_id.as_str()],
            "read_tool_result must never offload its own page into a chained artifact"
        );
        let data = events
            .iter()
            .find_map(|event| match &event.payload {
                AgentSessionEventPayload::ToolResult {
                    call_id,
                    status,
                    data,
                    ..
                } if call_id == "read-page-1" => {
                    assert_eq!(*status, AgentToolResultStatus::Completed);
                    data.clone()
                }
                _ => None,
            })
            .expect("read_tool_result ToolResult event");
        assert_eq!(data["artifactRef"], serde_json::json!(stored.artifact_id));
        assert!(data.get("truncated").is_none());
        assert_eq!(
            data["readBytes"],
            serde_json::json!(super::super::tool_output::READ_TOOL_RESULT_PAGE_BYTES)
        );
        let excerpt = data["untrustedExcerpt"]
            .as_str()
            .expect("inline untrustedExcerpt");
        assert_eq!(
            excerpt.len(),
            super::super::tool_output::READ_TOOL_RESULT_PAGE_BYTES
        );
        assert!(excerpt.contains("vimrc line"));
        assert!(
            serde_json::to_vec(&data).unwrap().len() > MAX_INLINE_TOOL_DATA_BYTES,
            "test must cover a default page whose serialized JSON exceeds MAX_INLINE_TOOL_DATA_BYTES"
        );
    }

    #[test]
    fn observation_only_tool_filter_hides_mutating_and_unrecoverable_terminal_tools() {
        for tool in [
            "write_file",
            "edit_file",
            "apply_patch",
            "trash_file",
            "write_process_input",
            "kill_process",
            "write_terminal_input",
        ] {
            assert!(is_observation_only_blocked_tool(tool, false));
            assert!(is_observation_only_blocked_tool(tool, true));
        }
        assert!(!is_observation_only_blocked_tool(
            "run_terminal_command",
            false
        ));
        assert!(is_observation_only_blocked_tool(
            "run_terminal_command",
            true
        ));
        for tool in [
            "read_file",
            "list_directory",
            "search_text",
            "inspect_service",
            "query_logs",
            "probe_http",
            "read_terminal",
            "wait_terminal",
        ] {
            assert!(!is_observation_only_blocked_tool(tool, false));
            assert!(!is_observation_only_blocked_tool(tool, true));
        }
    }

    #[test]
    fn native_policy_denials_omit_input_schema_and_mark_non_retryable() {
        let root = tempfile::tempdir().unwrap();
        let sessions = AgentSessionStore::default();
        sessions.configure(root.path().to_path_buf()).unwrap();
        let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
            "kind": "remote",
            "targetId": "remote-1",
            "sessionId": "ssh-1",
            "profileId": "profile-1",
            "host": "10.0.0.1",
            "port": 22,
            "username": "admin"
        }))
        .unwrap();
        sessions
            .create(super::super::CreateAgentSessionRequest {
                session_id: "policy-denial".into(),
                task_id: "policy-denial-task".into(),
                goal: "Check sudo privileges".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: Some(target.clone()),
                permission_mode: Some(super::super::AgentSessionPermissionMode::Operator),
                execution_surface: super::super::AgentExecutionSurface::Direct,
                success_criteria: vec![],
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        let pipeline = AgentToolPipeline::new(
            Default::default(),
            sessions.clone(),
            Default::default(),
            Arc::new(NativeToolRuntimeSlot::default()),
            Default::default(),
            Default::default(),
            Default::default(),
        );
        let make_request = |call_id: &str| NativeToolRequest {
            session_id: "policy-denial".into(),
            task_id: "policy-denial-task".into(),
            goal: "Check sudo privileges".into(),
            success_criteria: vec![],
            turn_id: "turn-1".into(),
            step_id: "step-1".into(),
            request_id: format!("req-{call_id}"),
            scratch_target: target.clone(),
            target: target.clone(),
            permission_mode: super::super::AgentSessionPermissionMode::Operator,
            execution_surface: super::super::AgentExecutionSurface::Direct,
            model_call: ModelToolCall {
                call_id: call_id.into(),
                provider_call_id: None,
                name: "run_terminal_command".into(),
                arguments: serde_json::json!({"command": "sudo -n -l", "explanation": "check sudo"}),
            },
        };
        let policy_reasons = [
            super::super::REMOTE_PRIVILEGE_DENIED,
            super::super::SUDO_POLICY_DENIED,
            "AGENT_CRITICAL_OPERATION_DENIED: blocked",
            "SANDBOX_READ_ONLY: read-only SSH sandbox",
            "SANDBOX_TOOL_UNAVAILABLE: disabled in remote sandbox",
            "LOCAL_SANDBOX_OPERATION_UNSUPPORTED",
            "AGENT_SUDO_UNAVAILABLE: no configured runner",
            "TERMINAL_REMOTE_INTERACTIVE_TOOLS_DISABLED",
        ];
        for (index, reason) in policy_reasons.into_iter().enumerate() {
            assert_eq!(
                pipeline
                    .commit_prepare_failure(&make_request(&format!("policy-{index}")), reason)
                    .unwrap(),
                ToolPipelineSettlement::Completed
            );
        }
        assert_eq!(
            pipeline
                .commit_prepare_failure(
                    &make_request("schema-err"),
                    "run_terminal_command schema rejected arguments: missing command",
                )
                .unwrap(),
            ToolPipelineSettlement::Completed
        );
        let events = sessions.all_events("policy-denial").unwrap();
        let results: Vec<_> = events
            .iter()
            .filter_map(|event| match &event.payload {
                AgentSessionEventPayload::ToolResult {
                    call_id,
                    status,
                    data: Some(data),
                    ..
                } => Some((call_id.as_str(), *status, data)),
                _ => None,
            })
            .collect();
        let policy_count = policy_reasons.len();
        assert_eq!(results.len(), policy_count + 1);
        for (call_id, status, data) in &results[..policy_count] {
            assert_eq!(*status, AgentToolResultStatus::Rejected, "{call_id}");
            assert_eq!(data["code"], "TOOL_PREPARATION_REJECTED");
            assert_eq!(data["phase"], "preparation");
            assert_eq!(data["execution"], "notStarted");
            assert_eq!(data["executed"], false);
            assert_eq!(data["retryable"], false);
            assert_eq!(data["policyDenied"], true);
            assert_eq!(data["recoveryAction"], "doNotRetryPolicyDeniedAction");
            assert!(data.get("inputSchema").is_none(), "{call_id}");
        }
        let (_, schema_status, schema_data) = results[policy_count];
        assert_eq!(schema_status, AgentToolResultStatus::Rejected);
        assert_eq!(schema_data["code"], "TOOL_PREPARATION_REJECTED");
        assert_eq!(
            schema_data["recoveryAction"],
            "inspectErrorAndCorrectRequest"
        );
        assert!(schema_data.get("policyDenied").is_none());
        assert!(schema_data.get("inputSchema").is_some());
    }

    #[test]
    fn default_approval_ttl_is_five_minutes_and_session_allowlist_rules_fail_closed() {
        assert_eq!(DEFAULT_NATIVE_APPROVAL_TTL_MS, 300_000);
        let make = |tool: &str, args: Value, effect: AgentSessionEffect, prompt: &str| {
            let target = AgentSessionTarget {
                kind: "local".into(),
                target_id: "local-1".into(),
                session_id: "term-1".into(),
                label: None,
                profile_id: None,
                host: None,
                port: None,
                username: None,
                cwd: Some("/workspace".into()),
                root_path: None,
                local_root: None,
                source_root: None,
                remote_sandbox_required: None,
                local_sandbox_required: None,
            };
            let request = NativeToolRequest {
                session_id: "s1".into(),
                task_id: "t1".into(),
                turn_id: "turn-1".into(),
                step_id: "step-1".into(),
                request_id: "req-1".into(),
                goal: "test".into(),
                success_criteria: Vec::new(),
                permission_mode: super::super::AgentSessionPermissionMode::ScopedAutopilot,
                execution_surface: super::super::AgentExecutionSurface::Direct,
                target: target.clone(),
                scratch_target: target,
                model_call: ModelToolCall {
                    call_id: "c1".into(),
                    provider_call_id: None,
                    name: tool.into(),
                    arguments: args.clone(),
                },
            };
            let preparation = NativeToolPreparation {
                token: "tok".into(),
                call: RecordedToolCall {
                    call_id: "c1".into(),
                    provider_call_id: None,
                    name: tool.into(),
                    native_name: Some(tool.into()),
                    arguments: args,
                    title: None,
                    effect: Some(effect),
                    target: Some(request.target.clone()),
                },
                requires_approval: true,
                prompt: prompt.into(),
                expires_at_unix_ms: u64::MAX,
                idempotency: NativeToolIdempotency::Conditional,
                parallel: false,
                exclusive: true,
            };
            (request, preparation)
        };

        let (req, prep) = make(
            "exec_command",
            serde_json::json!({"command": "git status --short"}),
            AgentSessionEffect::ReadOnly,
            "run command",
        );
        assert_eq!(
            derive_session_allow_rule(&req, &prep),
            Some(SessionAllowRule::CommandPrefix {
                target_id: "local-1".into(),
                executable: "git".into(),
                subcommand: Some("status".into()),
            })
        );

        let (req, prep) = make(
            "exec_command",
            serde_json::json!({"command": "pnpm test"}),
            AgentSessionEffect::StateChange,
            "run tests",
        );
        assert_eq!(
            derive_session_allow_rule(&req, &prep),
            Some(SessionAllowRule::CommandPrefix {
                target_id: "local-1".into(),
                executable: "pnpm".into(),
                subcommand: Some("test".into()),
            })
        );

        for blocked in [
            "bash -c 'echo hi'",
            "python3 -c 'print(1)'",
            "git push origin main",
            "rm -rf dist",
            "git status && rm -rf /tmp/x",
            "git status | cat",
            "git diff > out.txt",
            "cat .env",
            "cat ../.ssh/id_rsa",
        ] {
            let (req, prep) = make(
                "exec_command",
                serde_json::json!({"command": blocked}),
                AgentSessionEffect::StateChange,
                "run command",
            );
            assert_eq!(
                derive_session_allow_rule(&req, &prep),
                None,
                "blocked command `{blocked}` must never produce a session allow rule"
            );
        }

        let (req, prep) = make(
            "exec_command",
            serde_json::json!({"command": "git status", "elevated": true}),
            AgentSessionEffect::StateChange,
            "sudo",
        );
        assert_eq!(derive_session_allow_rule(&req, &prep), None);

        let (req, prep) = make(
            "edit_file",
            serde_json::json!({"path": "src/main.rs"}),
            AgentSessionEffect::StateChange,
            "edit",
        );
        assert_eq!(
            derive_session_allow_rule(&req, &prep),
            Some(SessionAllowRule::Tool {
                target_id: "local-1".into(),
                tool_name: "edit_file".into(),
            })
        );

        let (req, prep) = make(
            "edit_file",
            serde_json::json!({"path": ".env"}),
            AgentSessionEffect::StateChange,
            "Sensitive paths: .env",
        );
        assert_eq!(derive_session_allow_rule(&req, &prep), None);

        let (mut plan_req, plan_prep) = make(
            "read_file",
            serde_json::json!({"path": "README.md"}),
            AgentSessionEffect::ReadOnly,
            "read",
        );
        plan_req.permission_mode = super::super::AgentSessionPermissionMode::Plan;
        assert_eq!(derive_session_allow_rule(&plan_req, &plan_prep), None);
    }

    #[test]
    fn persistent_host_allow_rule_narrows_to_safe_remote_patterns_and_revokes_on_identity_change() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("approval-rules.db")).unwrap();
        db.insert_profile(&crate::models::ProfileRow {
            id: "prof-prod".into(),
            name: "Prod".into(),
            host: "prod.example.com".into(),
            port: 22,
            username: "ops".into(),
            auth_method: crate::models::ProfileAuthMethod::Key,
            keychain_key_id: None,
            jump_host_config: None,
            organization_json: None,
            created_at: 1,
            updated_at: 1,
            transport_mode: crate::models::SshTransportMode::Builtin,
            openssh_alias: None,
            remote_helper_mode: crate::models::RemoteHelperMode::Off,
        })
        .unwrap();

        let make_remote =
            |name: &str, args: serde_json::Value, effect: AgentSessionEffect, host: &str| {
                let target = AgentSessionTarget {
                    kind: "remote".into(),
                    target_id: "remote-1".into(),
                    session_id: "term-1".into(),
                    label: Some("Prod".into()),
                    profile_id: Some("prof-prod".into()),
                    host: Some(host.into()),
                    port: Some(22),
                    username: Some("ops".into()),
                    cwd: Some("/srv/app".into()),
                    root_path: None,
                    local_root: None,
                    local_sandbox_required: None,
                    source_root: None,
                    remote_sandbox_required: None,
                };
                let req = NativeToolRequest {
                    session_id: "sess-1".into(),
                    task_id: "task-1".into(),
                    turn_id: "turn-1".into(),
                    step_id: "step-1".into(),
                    request_id: "req-1".into(),
                    goal: "test".into(),
                    success_criteria: Vec::new(),
                    permission_mode: super::super::AgentSessionPermissionMode::RequestApproval,
                    execution_surface: super::super::AgentExecutionSurface::BoundTerminal,
                    target: target.clone(),
                    scratch_target: target.clone(),
                    model_call: ModelToolCall {
                        call_id: "call-1".into(),
                        provider_call_id: None,
                        name: name.into(),
                        arguments: args.clone(),
                    },
                };
                let prep = NativeToolPreparation {
                    token: "tok".into(),
                    call: RecordedToolCall {
                        call_id: "call-1".into(),
                        provider_call_id: None,
                        name: name.into(),
                        native_name: Some(name.into()),
                        arguments: args,
                        title: None,
                        effect: Some(effect),
                        target: Some(target),
                    },
                    requires_approval: true,
                    prompt: "Approve".into(),
                    expires_at_unix_ms: 1000,
                    idempotency: NativeToolIdempotency::Yes,
                    parallel: false,
                    exclusive: false,
                };
                (req, prep)
            };

        let (cmd_req, cmd_prep) = make_remote(
            "terminal_execute",
            serde_json::json!({"command": "docker logs api --tail 100"}),
            AgentSessionEffect::StateChange,
            "prod.example.com",
        );
        let cmd_rule = derive_persistent_host_allow_rule(&db, &cmd_req, &cmd_prep).unwrap();
        assert_eq!(cmd_rule.rule_kind, "commandPrefix");
        assert_eq!(cmd_rule.rule_key, "docker logs");

        let (read_req, read_prep) = make_remote(
            "query_logs",
            serde_json::json!({"service": "nginx"}),
            AgentSessionEffect::ReadOnly,
            "prod.example.com",
        );
        let read_rule = derive_persistent_host_allow_rule(&db, &read_req, &read_prep).unwrap();
        assert_eq!(read_rule.rule_kind, "tool");
        assert_eq!(read_rule.rule_key, "query_logs");

        // Mutating file tools must never persist across sessions.
        let (edit_req, edit_prep) = make_remote(
            "edit_file",
            serde_json::json!({"path": "/etc/nginx/nginx.conf"}),
            AgentSessionEffect::StateChange,
            "prod.example.com",
        );
        assert!(derive_persistent_host_allow_rule(&db, &edit_req, &edit_prep).is_none());

        // Drifted host identity must not match.
        let (drifted_req, drifted_prep) = make_remote(
            "terminal_execute",
            serde_json::json!({"command": "docker logs api"}),
            AgentSessionEffect::StateChange,
            "other.example.com",
        );
        assert!(derive_persistent_host_allow_rule(&db, &drifted_req, &drifted_prep).is_none());

        // Observe -> promote -> auto hit -> revoke on host identity change.
        db.record_profile_manual_approval(
            "apr_1",
            "prof-prod",
            "commandPrefix",
            "docker logs",
            Some("docker"),
            Some("logs"),
            None,
            false,
            100,
        )
        .unwrap();
        assert!(!db
            .is_profile_approval_rule_allowed("prof-prod", "commandPrefix", "docker logs")
            .unwrap());
        assert_eq!(
            db.get_profile_approval_rule_count("prof-prod", "commandPrefix", "docker logs")
                .unwrap(),
            1
        );

        db.record_profile_manual_approval(
            "apr_2",
            "prof-prod",
            "commandPrefix",
            "docker logs",
            Some("docker"),
            Some("logs"),
            None,
            true,
            200,
        )
        .unwrap();
        assert!(db
            .is_profile_approval_rule_allowed("prof-prod", "commandPrefix", "docker logs")
            .unwrap());
        db.record_profile_approval_auto_hit("prof-prod", "commandPrefix", "docker logs", 300)
            .unwrap();
        let summary = db.profile_approval_rule_summary("prof-prod").unwrap();
        assert_eq!(summary.allowed_count, 1);
        assert_eq!(summary.total_auto_hits, 1);

        let mut profile = db.get_profile("prof-prod").unwrap().unwrap();
        profile.host = "changed.example.com".into();
        db.update_profile("prof-prod", &profile).unwrap();
        assert!(!db
            .is_profile_approval_rule_allowed("prof-prod", "commandPrefix", "docker logs")
            .unwrap());
        assert_eq!(
            db.list_profile_approval_rules("prof-prod").unwrap().len(),
            0
        );
    }

    #[test]
    fn edit_file_auto_binds_session_sha256_by_scope_and_reuses_frozen_digest_on_revalidation() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = AgentSessionStore::default();
        sessions.configure(dir.path().to_path_buf()).unwrap();
        let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
            "kind": "local",
            "targetId": "local-1",
            "sessionId": "term-1",
            "cwd": "/workspace",
            "rootPath": "/workspace"
        }))
        .unwrap();
        let session_id = "session-edit-bind".to_string();
        sessions
            .create(super::super::CreateAgentSessionRequest {
                session_id: session_id.clone(),
                task_id: "task-edit-bind".into(),
                goal: "edit file".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: Some(target.clone()),
                permission_mode: Some(super::super::AgentSessionPermissionMode::ScopedAutopilot),
                execution_surface: super::super::AgentExecutionSurface::Direct,
                success_criteria: Vec::new(),
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        let pipeline = AgentToolPipeline::new(
            Default::default(),
            sessions.clone(),
            Default::default(),
            Arc::new(NativeToolRuntimeSlot::default()),
            Default::default(),
            Default::default(),
            Default::default(),
        );

        let digest_v1 = "a".repeat(64);
        let digest_v2 = "b".repeat(64);

        // No prior read -> auto-bind rejects cleanly.
        let mut req = NativeToolRequest {
            session_id: session_id.clone(),
            task_id: "task-edit-bind".into(),
            goal: "edit file".into(),
            success_criteria: Vec::new(),
            turn_id: "turn-1".into(),
            step_id: "step-1".into(),
            request_id: "req-1".into(),
            model_call: ModelToolCall {
                call_id: "call-edit-1".into(),
                provider_call_id: None,
                name: "edit_file".into(),
                arguments: serde_json::json!({
                    "path": "src/app.ts",
                    "oldString": "old",
                    "newString": "new"
                }),
            },
            target: target.clone(),
            scratch_target: target.clone(),
            permission_mode: super::super::AgentSessionPermissionMode::ScopedAutopilot,
            execution_surface: super::super::AgentExecutionSurface::Direct,
        };
        let err = pipeline
            .bind_edit_file_precondition(&mut req, None)
            .unwrap_err();
        assert!(err.contains("call read_file first"), "unexpected: {err}");

        // Record a read_file on workspace scope -> auto-bind resolves digest_v1.
        let append_read_result = |step_id: &str, call_id: &str, digest: &str| {
            sessions
                .append(
                    &session_id,
                    Some("turn-1".into()),
                    Some(step_id.into()),
                    AgentSessionEventPayload::ToolCall {
                        call: RecordedToolCall {
                            call_id: call_id.into(),
                            provider_call_id: None,
                            name: "read_file".into(),
                            native_name: Some("read_file".into()),
                            arguments: serde_json::json!({ "path": "src/app.ts" }),
                            title: None,
                            effect: Some(AgentSessionEffect::ReadOnly),
                            target: Some(target.clone()),
                        },
                    },
                )
                .unwrap();
            sessions
                .append(
                    &session_id,
                    Some("turn-1".into()),
                    Some(step_id.into()),
                    AgentSessionEventPayload::ToolApproval {
                        request_id: "req-read".into(),
                        call_id: call_id.into(),
                        approval_id: None,
                        status: AgentToolApprovalStatus::Approved,
                        risk: Some(AgentSessionEffect::ReadOnly),
                        reason: Some("auto".into()),
                        expires_at_unix_ms: None,
                        prompt: None,
                    },
                )
                .unwrap();
            sessions
                .append(
                    &session_id,
                    Some("turn-1".into()),
                    Some(step_id.into()),
                    AgentSessionEventPayload::ToolExecution {
                        call_id: call_id.into(),
                        status: super::super::AgentToolExecutionStatus::Dispatched,
                        idempotency: "yes".into(),
                    },
                )
                .unwrap();
            sessions
                .append(
                    &session_id,
                    Some("turn-1".into()),
                    Some(step_id.into()),
                    AgentSessionEventPayload::ToolResult {
                        call_id: call_id.into(),
                        name: "read_file".into(),
                        status: AgentToolResultStatus::Completed,
                        summary: "read".into(),
                        data: Some(serde_json::json!({
                            "path": "/workspace/src/app.ts",
                            "sha256": digest
                        })),
                        duration_ms: Some(1),
                        evidence_refs: Vec::new(),
                    },
                )
                .unwrap();
        };
        append_read_result("step-1", "call-read-1", &digest_v1);

        // Scratch scope must not inherit workspace digest.
        let mut scratch_req = req.clone();
        scratch_req.model_call.arguments = serde_json::json!({
            "path": "src/app.ts",
            "fileScope": "scratch",
            "oldString": "old",
            "newString": "new"
        });
        assert!(pipeline
            .bind_edit_file_precondition(&mut scratch_req, None)
            .is_err());

        // Workspace scope auto-binds digest_v1 (even with leading "./").
        let mut ws_req = req.clone();
        ws_req.model_call.arguments = serde_json::json!({
            "path": "./src/app.ts",
            "oldString": "old",
            "newString": "new"
        });
        pipeline
            .bind_edit_file_precondition(&mut ws_req, None)
            .unwrap();
        assert_eq!(
            ws_req.model_call.arguments["precondition"]["sha256"],
            digest_v1
        );

        // Even if a newer read_file records digest_v2 later, approval revalidation
        // must reuse the frozen digest_v1 from approved_call.
        append_read_result("step-2", "call-read-2", &digest_v2);

        let approved = RecordedToolCall {
            call_id: "call-edit-1".into(),
            provider_call_id: None,
            name: "edit_file".into(),
            native_name: Some("edit_file".into()),
            arguments: ws_req.model_call.arguments.clone(),
            title: None,
            effect: Some(AgentSessionEffect::StateChange),
            target: Some(target),
        };
        let mut revalidate_req = req;
        pipeline
            .bind_edit_file_precondition(&mut revalidate_req, Some(&approved))
            .unwrap();
        assert_eq!(
            revalidate_req.model_call.arguments["precondition"]["sha256"],
            digest_v1
        );
    }

    #[tokio::test]
    async fn parallel_continuable_spawns_overlap_and_preserve_result_order() {
        struct BarrierOrchestration {
            barrier: Arc<tokio::sync::Barrier>,
        }

        #[async_trait]
        impl OrchestrationToolRuntime for BarrierOrchestration {
            async fn execute(
                &self,
                request: OrchestrationToolRequest,
                _cancellation: CancellationToken,
            ) -> Result<OrchestrationToolResult, String> {
                self.barrier.wait().await;
                Ok(OrchestrationToolResult {
                    status: AgentToolResultStatus::Completed,
                    summary: format!("done {}", request.call.call_id),
                    data: Some(serde_json::json!({ "callId": request.call.call_id })),
                    evidence_refs: Vec::new(),
                    result_committed: false,
                })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let sessions = AgentSessionStore::default();
        sessions.configure(dir.path().to_path_buf()).unwrap();
        let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
            "kind": "local",
            "targetId": "local-1",
            "sessionId": "terminal-1",
            "cwd": dir.path().to_string_lossy().to_string(),
        }))
        .unwrap();
        sessions
            .create(super::super::CreateAgentSessionRequest {
                session_id: "parent-continuable".into(),
                task_id: "task-continuable".into(),
                goal: "parallel continuable spawn test".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: Some(target),
                permission_mode: Some(super::super::AgentSessionPermissionMode::Operator),
                execution_surface: super::super::AgentExecutionSurface::Direct,
                success_criteria: vec![],
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        let registry = super::super::AgentRegistry::default();
        let provider: crate::ai::AiProviderConfig = serde_json::from_value(serde_json::json!({
            "profile": "ollama",
            "id": "ollama",
            "kind": "ollama",
            "baseUrl": "http://127.0.0.1:11434",
            "model": "qwen3.8",
            "requiresApiKey": false,
        }))
        .unwrap();
        use crate::llm::adapter::ModelAdapterFactory;
        let adapter = crate::llm::registry::HttpModelAdapterFactory
            .create(provider.clone(), None)
            .unwrap();
        let _handle = registry
            .attach(
                sessions.clone(),
                "parent-continuable".into(),
                provider,
                adapter,
            )
            .unwrap();
        let entry = registry.get("parent-continuable").unwrap().unwrap();
        let orchestration_impl: Arc<dyn OrchestrationToolRuntime> =
            Arc::new(BarrierOrchestration {
                barrier: Arc::new(tokio::sync::Barrier::new(2)),
            });
        let orchestration = OrchestrationToolRuntimeSlot::default();
        *orchestration.inner.lock().unwrap() = Some(Arc::downgrade(&orchestration_impl));
        let pipeline = AgentToolPipeline::new(
            registry,
            sessions.clone(),
            Default::default(),
            Arc::new(NativeToolRuntimeSlot::default()),
            Default::default(),
            orchestration,
            Default::default(),
        );
        let calls = vec![
            ModelToolCall {
                call_id: "cont-1".into(),
                provider_call_id: None,
                name: "spawn_continuable_agent".into(),
                arguments: serde_json::json!({ "goal": "a" }),
            },
            ModelToolCall {
                call_id: "cont-2".into(),
                provider_call_id: None,
                name: "spawn_continuable_agent".into(),
                arguments: serde_json::json!({ "goal": "b" }),
            },
        ];

        let settlement = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            pipeline.process_model_calls(&entry, "turn-1", "step-1", "req-1", calls),
        )
        .await
        .expect("two spawn_continuable_agent calls must execute concurrently without deadlock")
        .unwrap();
        assert!(matches!(settlement, ToolPipelineSettlement::Completed));
    }

    #[tokio::test]
    async fn mid_batch_user_steering_skips_remaining_calls_without_cancelling_turn() {
        struct SteeringInjectingRuntime {
            sessions: AgentSessionStore,
            session_id: String,
            executed: Arc<std::sync::Mutex<Vec<String>>>,
        }

        impl NativeToolRuntime for SteeringInjectingRuntime {
            fn prepare(&self, request: NativeToolRequest) -> Result<NativeToolPreparation, String> {
                Ok(NativeToolPreparation {
                    token: request.model_call.call_id.clone(),
                    call: RecordedToolCall {
                        call_id: request.model_call.call_id,
                        provider_call_id: None,
                        name: request.model_call.name.clone(),
                        native_name: Some(request.model_call.name),
                        arguments: request.model_call.arguments,
                        title: None,
                        effect: Some(AgentSessionEffect::StateChange),
                        target: Some(request.target),
                    },
                    requires_approval: false,
                    prompt: String::new(),
                    expires_at_unix_ms: current_unix_ms() + 60_000,
                    idempotency: NativeToolIdempotency::No,
                    parallel: false,
                    exclusive: false,
                })
            }
            fn execute(
                &self,
                token: &str,
                _approved: bool,
                _cancellation: CancellationToken,
            ) -> Result<NativeToolResult, String> {
                self.executed.lock().unwrap().push(token.to_string());
                if token == "cmd-1" {
                    self.sessions
                        .append(
                            &self.session_id,
                            None,
                            None,
                            AgentSessionEventPayload::InboxSpliced {
                                operation: super::super::AgentInboxOperation::Enqueued,
                                lane: AgentInboxLane::NextStep,
                                messages: vec![AgentInboxMessage {
                                    images: Vec::new(),
                                    message_id: "steer-msg-1".into(),
                                    client_submission_id: None,
                                    content: "Stop and switch approach".into(),
                                    source: AgentMessageSource::user(),
                                    terminal_context: None,
                                }],
                            },
                        )
                        .unwrap();
                }
                Ok(NativeToolResult {
                    call_id: token.to_string(),
                    native_name: "run_terminal_command".into(),
                    target_id: "local-1".into(),
                    effect: AgentSessionEffect::StateChange,
                    status: AgentToolResultStatus::Completed,
                    summary: "ok".into(),
                    data: None,
                    duration_ms: Some(1),
                    evidence_refs: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            fn abandon(&self, _token: &str) {}
        }

        let dir = tempfile::tempdir().unwrap();
        let sessions = AgentSessionStore::default();
        sessions.configure(dir.path().to_path_buf()).unwrap();
        let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
            "kind": "local",
            "targetId": "local-1",
            "sessionId": "term-1",
            "cwd": dir.path().to_string_lossy().to_string(),
        }))
        .unwrap();
        sessions
            .create(super::super::CreateAgentSessionRequest {
                session_id: "sess-steer".into(),
                task_id: "task-steer".into(),
                goal: "steering test".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: Some(target),
                permission_mode: Some(super::super::AgentSessionPermissionMode::Operator),
                execution_surface: super::super::AgentExecutionSurface::Direct,
                success_criteria: vec![],
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        let registry = super::super::AgentRegistry::default();
        let provider: crate::ai::AiProviderConfig = serde_json::from_value(serde_json::json!({
            "profile": "ollama",
            "id": "ollama",
            "kind": "ollama",
            "baseUrl": "http://127.0.0.1:11434",
            "model": "qwen3.8",
            "requiresApiKey": false,
        }))
        .unwrap();
        use crate::llm::adapter::ModelAdapterFactory;
        let adapter = crate::llm::registry::HttpModelAdapterFactory
            .create(provider.clone(), None)
            .unwrap();
        let _handle = registry
            .attach(sessions.clone(), "sess-steer".into(), provider, adapter)
            .unwrap();
        let entry = registry.get("sess-steer").unwrap().unwrap();
        let executed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let slot = Arc::new(NativeToolRuntimeSlot::default());
        slot.install(Arc::new(SteeringInjectingRuntime {
            sessions: sessions.clone(),
            session_id: "sess-steer".into(),
            executed: Arc::clone(&executed),
        }))
        .unwrap();
        let pipeline = AgentToolPipeline::new(
            registry,
            sessions.clone(),
            Default::default(),
            slot,
            Default::default(),
            Default::default(),
            Default::default(),
        );
        let calls = vec![
            ModelToolCall {
                call_id: "cmd-1".into(),
                provider_call_id: None,
                name: "run_terminal_command".into(),
                arguments: serde_json::json!({ "command": "echo 1", "explanation": "first" }),
            },
            ModelToolCall {
                call_id: "cmd-2".into(),
                provider_call_id: None,
                name: "run_terminal_command".into(),
                arguments: serde_json::json!({ "command": "echo 2", "explanation": "second" }),
            },
        ];

        let settlement = pipeline
            .process_model_calls(&entry, "turn-1", "step-1", "req-1", calls)
            .await
            .unwrap();
        assert!(matches!(settlement, ToolPipelineSettlement::Completed));
        assert_eq!(*executed.lock().unwrap(), vec!["cmd-1".to_string()]);
        let results: Vec<(String, AgentToolResultStatus, String)> = sessions
            .all_events("sess-steer")
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.payload {
                AgentSessionEventPayload::ToolResult {
                    call_id,
                    status,
                    summary,
                    ..
                } => Some((call_id, status, summary)),
                _ => None,
            })
            .collect();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].0, "cmd-1");
        assert_eq!(results[0].1, AgentToolResultStatus::Completed);
        assert_eq!(results[1].0, "cmd-2");
        assert_eq!(results[1].1, AgentToolResultStatus::Rejected);
        assert!(results[1].2.contains("supersededByUserSteering"));
    }

    #[tokio::test]
    async fn serial_mutation_failure_short_circuits_mutations_without_blocking_reads() {
        struct FailFirstMutationRuntime {
            executed: Arc<std::sync::Mutex<Vec<String>>>,
        }

        impl NativeToolRuntime for FailFirstMutationRuntime {
            fn prepare(&self, request: NativeToolRequest) -> Result<NativeToolPreparation, String> {
                let is_read = request.model_call.name == "read_file";
                Ok(NativeToolPreparation {
                    token: format!(
                        "{}::{}",
                        request.model_call.call_id, request.model_call.name
                    ),
                    call: RecordedToolCall {
                        call_id: request.model_call.call_id,
                        provider_call_id: None,
                        name: request.model_call.name.clone(),
                        native_name: Some(request.model_call.name),
                        arguments: request.model_call.arguments,
                        title: None,
                        effect: Some(if is_read {
                            AgentSessionEffect::ReadOnly
                        } else {
                            AgentSessionEffect::StateChange
                        }),
                        target: Some(request.target),
                    },
                    requires_approval: false,
                    prompt: String::new(),
                    expires_at_unix_ms: current_unix_ms() + 60_000,
                    idempotency: if is_read {
                        NativeToolIdempotency::Yes
                    } else {
                        NativeToolIdempotency::No
                    },
                    parallel: is_read,
                    exclusive: false,
                })
            }
            fn execute(
                &self,
                token: &str,
                _approved: bool,
                _cancellation: CancellationToken,
            ) -> Result<NativeToolResult, String> {
                let (call_id, tool_name) = token.split_once("::").unwrap();
                self.executed.lock().unwrap().push(call_id.to_string());
                let is_read = tool_name == "read_file";
                let status = if call_id == "cmd-fail" {
                    AgentToolResultStatus::Failed
                } else {
                    AgentToolResultStatus::Completed
                };
                Ok(NativeToolResult {
                    call_id: call_id.to_string(),
                    native_name: tool_name.to_string(),
                    target_id: "local-1".into(),
                    effect: if is_read {
                        AgentSessionEffect::ReadOnly
                    } else {
                        AgentSessionEffect::StateChange
                    },
                    status,
                    summary: if status == AgentToolResultStatus::Failed {
                        "command failed".into()
                    } else {
                        "ok".into()
                    },
                    data: None,
                    duration_ms: Some(1),
                    evidence_refs: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
            fn abandon(&self, _token: &str) {}
        }

        let dir = tempfile::tempdir().unwrap();
        let sessions = AgentSessionStore::default();
        sessions.configure(dir.path().to_path_buf()).unwrap();
        let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
            "kind": "local",
            "targetId": "local-1",
            "sessionId": "term-1",
            "cwd": dir.path().to_string_lossy().to_string(),
        }))
        .unwrap();
        sessions
            .create(super::super::CreateAgentSessionRequest {
                session_id: "sess-failfast".into(),
                task_id: "task-failfast".into(),
                goal: "failfast test".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: Some(target),
                permission_mode: Some(super::super::AgentSessionPermissionMode::Operator),
                execution_surface: super::super::AgentExecutionSurface::Direct,
                success_criteria: vec![],
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        let registry = super::super::AgentRegistry::default();
        let provider: crate::ai::AiProviderConfig = serde_json::from_value(serde_json::json!({
            "profile": "ollama",
            "id": "ollama",
            "kind": "ollama",
            "baseUrl": "http://127.0.0.1:11434",
            "model": "qwen3.8",
            "requiresApiKey": false,
        }))
        .unwrap();
        use crate::llm::adapter::ModelAdapterFactory;
        let adapter = crate::llm::registry::HttpModelAdapterFactory
            .create(provider.clone(), None)
            .unwrap();
        let _handle = registry
            .attach(sessions.clone(), "sess-failfast".into(), provider, adapter)
            .unwrap();
        let entry = registry.get("sess-failfast").unwrap().unwrap();
        let executed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let slot = Arc::new(NativeToolRuntimeSlot::default());
        slot.install(Arc::new(FailFirstMutationRuntime {
            executed: Arc::clone(&executed),
        }))
        .unwrap();
        let pipeline = AgentToolPipeline::new(
            registry,
            sessions.clone(),
            Default::default(),
            slot,
            Default::default(),
            Default::default(),
            Default::default(),
        );
        let calls = vec![
            ModelToolCall {
                call_id: "cmd-fail".into(),
                provider_call_id: None,
                name: "run_terminal_command".into(),
                arguments: serde_json::json!({ "command": "false", "explanation": "fails" }),
            },
            ModelToolCall {
                call_id: "cmd-skip".into(),
                provider_call_id: None,
                name: "run_terminal_command".into(),
                arguments: serde_json::json!({ "command": "echo skipped", "explanation": "skip" }),
            },
            ModelToolCall {
                call_id: "read-keep".into(),
                provider_call_id: None,
                name: "read_file".into(),
                arguments: serde_json::json!({ "path": "a.txt" }),
            },
        ];

        let settlement = pipeline
            .process_model_calls(&entry, "turn-1", "step-1", "req-1", calls)
            .await
            .unwrap();
        assert!(matches!(settlement, ToolPipelineSettlement::Completed));
        assert_eq!(
            *executed.lock().unwrap(),
            vec!["cmd-fail".to_string(), "read-keep".to_string()]
        );
        let results: Vec<(String, AgentToolResultStatus, String)> = sessions
            .all_events("sess-failfast")
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.payload {
                AgentSessionEventPayload::ToolResult {
                    call_id,
                    status,
                    summary,
                    ..
                } => Some((call_id, status, summary)),
                _ => None,
            })
            .collect();
        assert_eq!(results.len(), 3);
        assert_eq!(results[0].1, AgentToolResultStatus::Failed);
        assert_eq!(results[1].1, AgentToolResultStatus::Rejected);
        assert!(results[1].2.contains("skippedAfterPriorToolFailure"));
        assert_eq!(results[2].1, AgentToolResultStatus::Completed);
    }
}

#[cfg(test)]
mod terminal_execution_recovery_tests {
    include!("tests/terminal_execution_recovery.rs");
}

#[cfg(test)]
mod update_plan_tests {
    include!("tests/update_plan.rs");
}
