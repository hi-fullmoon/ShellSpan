use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::agent_runtime::{
    AgentAuthorizeCallRequestNative, AgentEffectKindNative, AgentPermissionModeNative,
    AgentRequestNative, AgentToolCallNative, AgentToolResultStatusNative, AgentToolTargetNative,
    NativeExecutionContext, NativeToolEngine, PreparedAuthorizationNative,
    PreparedMcpAuthorizationNative, ToolIdempotencyNative, NATIVE_TOOL_CONTRACT_VERSION,
};
use crate::db::Database;
use crate::keychain::CredentialManager;
use crate::models::{SessionManager, SessionStatus, SessionTerminalKind};
use crate::terminal_broker::TerminalVisibleCommandRoute;

use super::{
    native_approval_ttl_ms, normalize_terminal_target_lookup_error, terminal_target_unavailable,
    AgentSessionEffect, AgentSessionPermissionMode, AgentSessionTarget, AgentToolResultStatus,
    ModelToolCall, NativeToolArtifact, NativeToolIdempotency, NativeToolPreparation,
    NativeToolRequest, NativeToolResult, NativeToolRuntime, RecordedToolCall,
};

enum PreparedAuthorization {
    Tool(Box<PreparedAuthorizationNative>),
    Mcp(Box<PreparedMcpAuthorizationNative>),
}

struct PreparedNativeCall {
    authorization: PreparedAuthorization,
    public_call_id: String,
    public_name: String,
    native_name: String,
    target_id: String,
    effect: AgentSessionEffect,
    started_at_unix_ms: u64,
    scratch: Option<super::scratch::ScratchLease>,
    model_arguments: Value,
}

pub(crate) struct NativeToolAdapter {
    app: Option<AppHandle>,
    services: NativeToolServices,
    engine: Arc<NativeToolEngine>,
    prepared: Mutex<HashMap<String, PreparedNativeCall>>,
    scratch: super::scratch::ScratchStore,
}

pub(crate) struct NativeToolServices {
    pub(crate) sessions: SessionManager,
    pub(crate) database: Database,
    pub(crate) credentials: CredentialManager,
    pub(crate) known_hosts_path: PathBuf,
    pub(crate) data_root: PathBuf,
}

impl NativeToolAdapter {
    pub(crate) fn new(app: AppHandle, engine: Arc<NativeToolEngine>) -> Result<Self, String> {
        let home = app
            .path()
            .home_dir()
            .map_err(|error| format!("failed to resolve ShellSpan home directory: {error}"))?;
        let data_root = crate::shellspan_data_dir(&home);
        #[cfg(target_os = "macos")]
        engine.configure_mac_sandbox_paths(data_root.clone(), app.path().resource_dir().ok())?;
        let mut adapter = Self::from_services(
            NativeToolServices {
                sessions: app.state::<SessionManager>().inner().clone(),
                database: app.state::<Database>().inner().clone(),
                credentials: app.state::<CredentialManager>().inner().clone(),
                known_hosts_path: crate::known_hosts::known_hosts_path(&app)?,
                data_root,
            },
            engine,
        )?;
        adapter.app = Some(app);
        Ok(adapter)
    }

    pub(crate) fn from_services(
        services: NativeToolServices,
        engine: Arc<NativeToolEngine>,
    ) -> Result<Self, String> {
        engine.configure_checkpoint_root(services.data_root.clone())?;
        let scratch = super::scratch::ScratchStore::open(&services.data_root)?;
        scratch.start_maintenance(
            services.database.clone(),
            services.credentials.clone(),
            services.known_hosts_path.clone(),
            &engine,
        )?;
        Ok(Self {
            app: None,
            services,
            engine,
            prepared: Mutex::new(HashMap::new()),
            scratch,
        })
    }

    fn configure(&self, runtime: &NativeToolEngine) -> Result<(), String> {
        runtime.reconcile_remote_visible_rollout()?;
        Ok(())
    }

    pub(crate) fn scratch_store(&self) -> super::scratch::ScratchStore {
        self.scratch.clone()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalCommandArguments {
    command: String,
    #[serde(alias = "description")]
    explanation: String,
    #[serde(default)]
    lifecycle_trust: TerminalLifecycleTrust,
    #[serde(default)]
    background: bool,
    #[serde(default)]
    handoff_to_user: bool,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SudoOperationArguments {
    sudo_operation_id: String,
    #[serde(alias = "description")]
    explanation: String,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteProcessInputArguments {
    process_handle: String,
    input: String,
    #[serde(default)]
    close: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WaitProcessModelArguments {
    process_handle: String,
    #[serde(default)]
    timeout_ms: Option<u64>,
    #[serde(default)]
    max_output_bytes: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KillProcessModelArguments {
    process_handle: String,
    #[serde(default)]
    signal: super::ProcessSignalNative,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum TerminalLifecycleTrust {
    #[default]
    Cooperative,
    DirectRequired,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct McpCallArguments {
    server_id: String,
    tool_name: String,
    arguments: Value,
}

fn resolve_managed_sudo_state(
    database: &Database,
    target: &AgentSessionTarget,
) -> super::tool_pipeline::ManagedSudoRuntimeState {
    use super::tool_pipeline::{ManagedSudoBlockReason, ManagedSudoRuntimeState};
    let Ok(native) = target_native(target) else {
        return ManagedSudoRuntimeState::None;
    };
    let AgentToolTargetNative::Remote {
        host,
        port,
        username,
        ..
    } = &native
    else {
        return ManagedSudoRuntimeState::None;
    };
    if let Ok(policy) = crate::sudo_policy::policy_for_target(database, &native) {
        let is_root = policy.username.trim().eq_ignore_ascii_case("root");
        if !is_root && policy.runner.is_some() && !policy.operations.is_empty() {
            return ManagedSudoRuntimeState::Active(policy.operations);
        }
        if is_root && (policy.runner.is_some() || !policy.operations.is_empty()) {
            return ManagedSudoRuntimeState::Blocked(ManagedSudoBlockReason::RootAccountPolicy);
        }
        if policy.runner.is_some() && policy.operations.is_empty() {
            return ManagedSudoRuntimeState::Blocked(
                ManagedSudoBlockReason::NoConfiguredOperations,
            );
        }
        if policy.runner.is_none() && !policy.operations.is_empty() {
            return ManagedSudoRuntimeState::Blocked(ManagedSudoBlockReason::RunnerNotEnabled);
        }
        if let Some(other_profile) = policy.managed_by_other_profile {
            return ManagedSudoRuntimeState::Blocked(
                ManagedSudoBlockReason::ManagedByOtherProfile(other_profile),
            );
        }
    }
    if database
        .is_managed_sudo_account(host, *port, username)
        .unwrap_or(false)
    {
        ManagedSudoRuntimeState::Blocked(ManagedSudoBlockReason::Unavailable)
    } else {
        ManagedSudoRuntimeState::None
    }
}

impl NativeToolRuntime for NativeToolAdapter {
    fn configured_sudo_operations(
        &self,
        target: &AgentSessionTarget,
    ) -> Vec<crate::sudo_policy::SudoOperation> {
        target_native(target)
            .and_then(|target| {
                crate::sudo_policy::policy_for_target(&self.services.database, &target)
            })
            .map(|policy| {
                if policy.runner.is_some() {
                    policy.operations
                } else {
                    Vec::new()
                }
            })
            .unwrap_or_default()
    }

    fn is_managed_sudo_target(&self, target: &AgentSessionTarget) -> bool {
        target_native(target)
            .and_then(|target| match target {
                AgentToolTargetNative::Remote {
                    host,
                    port,
                    username,
                    ..
                } => self
                    .services
                    .database
                    .is_managed_sudo_account(&host, port, &username),
                _ => Ok(false),
            })
            .unwrap_or(false)
    }

    fn managed_sudo_state(
        &self,
        target: &AgentSessionTarget,
    ) -> super::tool_pipeline::ManagedSudoRuntimeState {
        resolve_managed_sudo_state(&self.services.database, target)
    }

    fn remote_sandbox_state(
        &self,
        target: &AgentSessionTarget,
    ) -> super::tool_pipeline::RemoteSandboxRuntimeState {
        use super::tool_pipeline::RemoteSandboxRuntimeState;
        let Ok(native) = target_native(target) else {
            return RemoteSandboxRuntimeState::None;
        };
        let Ok(binding) = crate::remote_sandbox::binding_for_target(
            &native,
            &self.services.database,
            &self.services.known_hosts_path,
        ) else {
            return RemoteSandboxRuntimeState::None;
        };
        if crate::remote_sandbox::validate_session_requirement(
            binding.as_ref(),
            target.remote_sandbox_required,
        )
        .is_err()
        {
            return RemoteSandboxRuntimeState::PolicyChanged;
        }
        match binding.and_then(|binding| binding.state.policy) {
            Some(policy) => RemoteSandboxRuntimeState::Active(policy.mode),
            None => RemoteSandboxRuntimeState::None,
        }
    }

    fn agent_sandbox_enabled(&self) -> bool {
        self.services
            .database
            .require_agent_sandbox_enabled()
            .is_ok()
    }

    fn has_enabled_mcp_servers(&self, target: &AgentSessionTarget) -> bool {
        if target.kind != "local" || target.local_sandbox_required.is_some() {
            return false;
        }
        let Some(root) = target
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return false;
        };
        super::native::has_enabled_mcp_server_native(std::path::Path::new(root))
    }

    fn mcp_catalog_context(&self, target: &AgentSessionTarget) -> Option<String> {
        if target.kind != "local" || target.local_sandbox_required.is_some() {
            return None;
        }
        let root = target
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())?;
        super::native::summarize_enabled_mcp_servers_native(std::path::Path::new(root))
    }

    fn project_rules_context(&self, target: &AgentSessionTarget) -> Option<String> {
        if target.kind != "local" {
            return None;
        }
        let root = target
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())?;
        super::native::load_project_rules_native(std::path::Path::new(root))
    }

    fn host_memory_context(&self, target: &AgentSessionTarget) -> Option<String> {
        format_host_memory_for_target(&self.services.database, target)
    }

    fn user_memory_context(&self) -> Option<String> {
        super::memory::format_user_memory_for_prompt(&self.services.database)
    }

    fn preferred_ui_locale(&self) -> Option<String> {
        self.services
            .database
            .load_preferences()
            .ok()?
            .into_iter()
            .find(|(key, _)| key == "locale")
            .map(|(_, value)| serde_json::from_str::<String>(&value).unwrap_or(value))
            .filter(|value| !value.trim().is_empty())
    }

    fn terminal_execution_capabilities(
        &self,
        transport_session_id: &str,
    ) -> Result<Option<crate::terminal_broker::TerminalExecutionCapabilities>, String> {
        self.engine
            .terminal_execution_capabilities(transport_session_id)
            .map(Some)
    }

    fn terminal_interactive_tools_enabled(&self, remote_target: bool) -> bool {
        self.engine
            .terminal_broker_snapshot(None)
            .is_ok_and(|snapshot| {
                snapshot.interactive_tools_rollout.enabled
                    && (!remote_target
                        || (snapshot.remote_bound_terminal_rollout.enabled
                            && snapshot.remote_interactive_tools_rollout.enabled))
            })
    }

    fn vim_bridge_available(&self, terminal_id: &str) -> bool {
        self.services.sessions.has_vim_bridge(terminal_id)
            && self
                .engine
                .terminal_broker_snapshot(Some(terminal_id))
                .is_ok_and(|snapshot| {
                    snapshot.remote_bound_terminal_rollout.enabled
                        && snapshot.session.is_some_and(|session| {
                            session.open
                                && session.integration_state
                                    == crate::terminal_broker::TerminalIntegrationState::Ready
                        })
                })
    }

    fn list_file_references(
        &self,
        request: super::file_references::FileReferenceRequest,
    ) -> super::file_references::FileReferenceList {
        if request.target.kind == "local" {
            return super::file_references::read_local(request);
        }
        list_remote_file_references(
            request,
            &self.services.database,
            &self.services.credentials,
            &self.services.known_hosts_path,
        )
    }

    fn read_skills(
        &self,
        request: super::skill_runtime::SkillReadRequest,
    ) -> super::skill_runtime::SkillReadResult {
        if request.target.kind == "local" {
            return super::skill_runtime::read_local(request);
        }
        read_remote_skills(
            request,
            &self.services.database,
            &self.services.credentials,
            &self.services.known_hosts_path,
        )
    }

    fn prepare(&self, request: NativeToolRequest) -> Result<NativeToolPreparation, String> {
        self.prepare_with_approved_call(request, None)
    }

    fn prepare_with_approved_call(
        &self,
        mut request: NativeToolRequest,
        approved_call: Option<&RecordedToolCall>,
    ) -> Result<NativeToolPreparation, String> {
        let frozen_cwd = approved_call
            .filter(|call| call.native_name.as_deref() == Some("exec_command"))
            .and_then(|call| call.arguments.get("cwd").and_then(Value::as_str));
        let runtime = &self.engine;
        let sessions = &self.services.sessions;
        let database = &self.services.database;
        let credentials = &self.services.credentials;
        self.configure(runtime)?;
        let known_hosts_path = &self.services.known_hosts_path;
        let mut owner_target = target_native(&request.target)?;
        let (windows_sandbox, mac_sandbox) = match request.target.local_sandbox_required {
            Some(super::LocalSandboxKind::WindowsAppContainer) => (true, false),
            Some(super::LocalSandboxKind::MacNono) => (false, true),
            None => (false, false),
        };
        let is_local_sandbox_tool = |name: &str| {
            matches!(
                name,
                "run_terminal_command"
                    | "read_file"
                    | "list_directory"
                    | "search_text"
                    | "write_file"
                    | "edit_file"
                    | "apply_patch"
                    | "trash_file"
            )
        };
        if windows_sandbox {
            if !cfg!(windows) {
                return Err("WINDOWS_SANDBOX_UNAVAILABLE".into());
            }
            if request.execution_surface != super::AgentExecutionSurface::Direct {
                return Err("WINDOWS_SANDBOX_DIRECT_REQUIRED".into());
            }
            if !is_local_sandbox_tool(&request.model_call.name)
                || request.model_call.arguments["background"] == true
                || request.model_call.arguments["handoffToUser"] == true
                || request
                    .model_call
                    .arguments
                    .get("sudoOperationId")
                    .is_some()
                || disallows_local_sandbox_file_scope(
                    &request.model_call.name,
                    &request.model_call.arguments,
                )
            {
                return Err("LOCAL_SANDBOX_OPERATION_UNSUPPORTED".into());
            }
        }
        if mac_sandbox {
            if !cfg!(target_os = "macos") {
                return Err(
                    "LOCAL_SANDBOX_UNAVAILABLE: macOS managed local sandbox is not available on this platform"
                        .into(),
                );
            }
            let visible_pty_allowed = super::LocalSandboxKind::MacNono.supports_visible_pty()
                && request.execution_surface == super::AgentExecutionSurface::BoundTerminal;
            if !visible_pty_allowed
                && request.execution_surface != super::AgentExecutionSurface::Direct
            {
                return Err("MAC_SANDBOX_DIRECT_REQUIRED".into());
            }
            if !is_local_sandbox_tool(&request.model_call.name)
                || request.model_call.arguments["background"] == true
                || (!visible_pty_allowed && request.model_call.arguments["handoffToUser"] == true)
                || request
                    .model_call
                    .arguments
                    .get("sudoOperationId")
                    .is_some()
                || disallows_local_sandbox_file_scope(
                    &request.model_call.name,
                    &request.model_call.arguments,
                )
            {
                return Err("LOCAL_SANDBOX_OPERATION_UNSUPPORTED".into());
            }
        }
        #[cfg(all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ))]
        if super::native::mac_sandbox_preview_active()
            && matches!(owner_target, AgentToolTargetNative::Local { .. })
        {
            crate::commands::terminal_acceptance_directory()?;
            if request.execution_surface != super::AgentExecutionSurface::Direct
                || request.model_call.name != "run_terminal_command"
                || request.model_call.arguments["background"] == json!(true)
                || request.model_call.arguments["handoffToUser"] == json!(true)
                || request
                    .model_call
                    .arguments
                    .get("sudoOperationId")
                    .is_some()
            {
                return Err("MAC_SANDBOX_PREVIEW_DIRECT_ONLY: use a foreground Direct command in the managed workspace".into());
            }
        }
        let elevated_command = request.model_call.name == "run_terminal_command"
            && request
                .model_call
                .arguments
                .get("sudoOperationId")
                .is_some();
        let connection_sandbox =
            crate::remote_sandbox::binding_for_target(&owner_target, database, known_hosts_path)?;
        crate::remote_sandbox::validate_session_requirement(
            connection_sandbox.as_ref(),
            request.target.remote_sandbox_required,
        )?;
        let sandbox = if elevated_command {
            None
        } else {
            crate::sudo_policy::require_ordinary_remote_account(database, &owner_target)?;
            connection_sandbox
        };
        crate::remote_sandbox::guard_tool(
            sandbox.as_ref(),
            &request.model_call.name,
            &request.model_call.arguments,
        )?;
        let sandbox_enabled = sandbox.as_ref().is_some_and(|b| b.state.policy.is_some());
        if request.model_call.name == "run_terminal_command"
            && request.model_call.arguments["handoffToUser"] == json!(true)
            && (elevated_command || sandbox_enabled)
        {
            return Err("TERMINAL_HANDOFF_UNAVAILABLE: sandboxed and elevated commands cannot hand off terminal input".into());
        }
        let original_arguments = request.model_call.arguments.clone();
        let scratch_scope = super::scratch::take_scope(
            &request.model_call.name,
            &mut request.model_call.arguments,
        )?;
        if sandbox_enabled && scratch_scope {
            return Err("SANDBOX_TOOL_UNAVAILABLE: use the configured sandbox workspace instead of remote scratch".into());
        }
        let tracks_execution = request.model_call.name == "run_terminal_command"
            || is_model_process_tool(&request.model_call.name);
        let mut scratch = if !sandbox_enabled
            && !windows_sandbox
            && !mac_sandbox
            && (scratch_scope
                || (tracks_execution
                    && (request.target.kind == "local" || request.target.profile_id.is_some())))
        {
            super::scratch::validate_transport_target(&request.scratch_target, &request.target)?;
            let services = super::scratch::ScratchServices {
                database,
                credentials,
                known_hosts: known_hosts_path,
                engine: Some(runtime),
            };
            let reservation = if scratch_scope
                && matches!(
                    request.model_call.name.as_str(),
                    "write_file" | "edit_file" | "apply_patch"
                ) {
                Some(
                    request
                        .model_call
                        .arguments
                        .get("content")
                        .or_else(|| request.model_call.arguments.get("newString"))
                        .or_else(|| request.model_call.arguments.get("patch"))
                        .and_then(Value::as_str)
                        .map(|s| s.len() as u64)
                        .unwrap_or_else(|| {
                            request
                                .model_call
                                .arguments
                                .get("edits")
                                .and_then(Value::as_array)
                                .map(|items| {
                                    items
                                        .iter()
                                        .filter_map(|item| {
                                            item.get("newString")
                                                .and_then(Value::as_str)
                                                .map(|s| s.len() as u64)
                                        })
                                        .sum()
                                })
                                .unwrap_or(0)
                        }),
                )
            } else {
                None
            };
            Some(self.scratch.acquire(
                &request.session_id,
                &request.task_id,
                &request.scratch_target,
                current_unix_ms().saturating_add(native_approval_ttl_ms(&request.session_id)),
                scratch_scope,
                reservation,
                &services,
            )?)
        } else {
            None
        };
        if let Some(lease) = &mut scratch {
            lease.bind_execution_target(&request.target)?;
        }
        if scratch_scope {
            let root = &scratch
                .as_ref()
                .ok_or("scratch workspace unavailable")?
                .root;
            let scratch_id = format!(
                "scratch-{}",
                super::scratch::key(&request.session_id, &request.scratch_target)?
            );
            match &mut owner_target {
                AgentToolTargetNative::Local { target_id, cwd, .. } => {
                    *target_id = scratch_id;
                    *cwd = Some(root.clone());
                }
                AgentToolTargetNative::Remote {
                    target_id,
                    root_path,
                    ..
                } => {
                    *target_id = scratch_id;
                    *root_path = Some(root.clone());
                }
                _ => return Err("scratch requires a host target".into()),
            }
        }
        if !scratch_scope && bound_background_uses_independent_exec(&request, &owner_target) {
            if let AgentToolTargetNative::Local {
                session_id, cwd, ..
            } = &mut owner_target
            {
                if let Some(pinned) = frozen_cwd.filter(|dir| !dir.is_empty()) {
                    *cwd = Some(pinned.to_string());
                } else if let Ok(snapshot) = runtime.terminal_broker_snapshot(Some(session_id)) {
                    if let Some(live_cwd) = snapshot
                        .session
                        .and_then(|session| session.current_directory)
                        .filter(|dir| !dir.is_empty())
                    {
                        *cwd = Some(live_cwd);
                    }
                }
            }
        }
        #[cfg(target_os = "macos")]
        if mac_sandbox
            && request.execution_surface == super::AgentExecutionSurface::BoundTerminal
            && request.model_call.name == "run_terminal_command"
        {
            database.require_agent_sandbox_enabled()?;
            let expected_cwd = request.target.cwd.as_deref().ok_or_else(|| {
                "LOCAL_SANDBOX_TERMINAL_REQUIRED: managed local sandbox workspace is missing"
                    .to_string()
            })?;
            let (sandbox_transport_id, binding) = runtime
                .terminal_broker()
                .active_sandbox_transports_for_agent(&request.session_id)?
                .into_iter()
                .next()
                .ok_or_else(|| {
                    "LOCAL_SANDBOX_TERMINAL_REQUIRED: open the managed sandbox terminal before running visible commands"
                        .to_string()
                })?;
            if binding.kind != super::LocalSandboxKind::MacNono
                || binding.agent_session_id != request.session_id
                || binding.workspace_root != expected_cwd
            {
                return Err(
                    "LOCAL_SANDBOX_TERMINAL_REQUIRED: bound terminal does not match this managed sandbox session"
                        .into(),
                );
            }
            let live_policy = super::SandboxPolicy::for_mac_nono(
                &binding.workspace_root,
                &runtime.effective_sandbox_network_policy(database, &request.session_id)?,
            );
            if live_policy.digest() != binding.policy_digest {
                return Err(
                    "LOCAL_SANDBOX_POLICY_DRIFT: sandbox policy changed; restart the sandbox terminal to apply the new policy"
                        .into(),
                );
            }
            if let AgentToolTargetNative::Local { session_id, .. } = &mut owner_target {
                *session_id = sandbox_transport_id;
            }
        }
        let target = process_target_for_model_call(&request.model_call, &owner_target)?
            .unwrap_or_else(|| owner_target.clone());
        if matches!(
            request.model_call.name.as_str(),
            "read_terminal" | "write_terminal_input" | "wait_terminal"
        ) && matches!(&target, AgentToolTargetNative::Remote { .. })
            && !runtime
                .terminal_broker_snapshot(None)?
                .remote_interactive_tools_rollout
                .enabled
        {
            return Err("TERMINAL_REMOTE_INTERACTIVE_TOOLS_DISABLED".into());
        }
        let native_request_id = stable_native_id("request", &request.session_id);
        let frozen_targets = if matches!(target, AgentToolTargetNative::Process { .. }) {
            vec![owner_target, target.clone()]
        } else {
            vec![target.clone()]
        };
        let frozen_request = AgentRequestNative {
            contract_version: NATIVE_TOOL_CONTRACT_VERSION,
            request_id: native_request_id.clone(),
            user_session_id: request.session_id.clone(),
            task_id: request.task_id.clone(),
            goal: request.goal.clone(),
            success_criteria: native_success_criteria(&request.goal, &request.success_criteria),
            targets: frozen_targets,
            permission_mode: permission_mode_native(request.permission_mode),
        };

        if request.model_call.name == "call_mcp_tool" {
            let arguments: McpCallArguments =
                serde_json::from_value(request.model_call.arguments.clone())
                    .map_err(|error| format!("call_mcp_tool schema rejected arguments: {error}"))?;
            if arguments.server_id.trim().is_empty()
                || arguments.server_id.len() > 128
                || arguments.tool_name.trim().is_empty()
                || arguments.tool_name.len() > 128
                || !arguments.arguments.is_object()
            {
                return Err("call_mcp_tool schema rejected bounded fields".into());
            }
            let internal_call_id = stable_native_id(
                "call",
                &format!(
                    "{}\0{}\0{}",
                    request.session_id, request.step_id, request.model_call.call_id
                ),
            );
            let prepared = runtime.prepare_mcp_authorization(
                NativeExecutionContext {
                    #[cfg(windows)]
                    windows_sandbox_required: false,
                    #[cfg(target_os = "macos")]
                    mac_sandbox_required: false,
                    bound_terminal_surface: request.execution_surface
                        == super::AgentExecutionSurface::BoundTerminal,
                    request: frozen_request,
                    turn_id: request.turn_id.clone(),
                    step_id: request.step_id.clone(),
                },
                internal_call_id,
                &arguments.server_id,
                &arguments.tool_name,
                arguments.arguments,
                sessions,
                database,
            )?;
            if request.permission_mode == AgentSessionPermissionMode::Plan {
                return Err("planModeReadOnly: MCP tool execution is disabled in Plan mode. Finalize the plan and switch to an execution permission mode to run tools.".into());
            }
            let native_name = prepared.call.tool_name.clone();
            let effect = effect_from_native(prepared.effect.kind);
            let token = format!("prepared-{}", Uuid::new_v4().simple());
            let preparation = NativeToolPreparation {
                token: token.clone(),
                call: RecordedToolCall {
                    call_id: request.model_call.call_id.clone(),
                    provider_call_id: request.model_call.provider_call_id.clone(),
                    name: request.model_call.name.clone(),
                    native_name: Some(native_name.clone()),
                    arguments: request.model_call.arguments.clone(),
                    title: Some(native_name.clone()),
                    effect: Some(effect),
                    target: Some(request.target.clone()),
                },
                requires_approval: request.permission_mode != AgentSessionPermissionMode::Operator,
                prompt: prepared.native_prompt.clone(),
                expires_at_unix_ms: current_unix_ms()
                    .saturating_add(native_approval_ttl_ms(&request.session_id)),
                idempotency: NativeToolIdempotency::No,
                parallel: false,
                exclusive: true,
            };
            self.prepared
                .lock()
                .map_err(|_| "native prepared-call registry is unavailable".to_string())?
                .insert(
                    token,
                    PreparedNativeCall {
                        authorization: PreparedAuthorization::Mcp(Box::new(prepared)),
                        public_call_id: request.model_call.call_id,
                        public_name: request.model_call.name,
                        native_name,
                        target_id: request.target.target_id,
                        effect,
                        started_at_unix_ms: current_unix_ms(),
                        scratch: None,
                        model_arguments: original_arguments,
                    },
                );
            return Ok(preparation);
        }

        if sandbox_enabled && request.execution_surface != super::AgentExecutionSurface::Direct {
            return Err(crate::remote_sandbox::DIRECT_REQUIRED.into());
        }
        let direct_lifecycle_required =
            !elevated_command && terminal_command_requires_direct_lifecycle(&request)?;
        let independent_background =
            !elevated_command && bound_background_uses_independent_exec(&request, &target);
        let visible_route = if request.model_call.name == "run_terminal_command"
            && request.execution_surface == super::AgentExecutionSurface::BoundTerminal
            && !direct_lifecycle_required
            && !elevated_command
            && !independent_background
        {
            let route = match &target {
                AgentToolTargetNative::Local { session_id, .. } => {
                    let state = sessions.target_state(session_id).map_err(|error| {
                        normalize_terminal_target_lookup_error(session_id, error)
                    })?;
                    if state.terminal_kind != SessionTerminalKind::Local
                        || state.status != SessionStatus::Connected
                        || state.identity.host != "local"
                    {
                        return Err(terminal_target_unavailable(
                            "the frozen local terminal is disconnected or its identity changed",
                        ));
                    }
                    runtime.terminal_visible_command_route(session_id)?
                }
                AgentToolTargetNative::Remote {
                    session_id,
                    host,
                    port,
                    username,
                    ..
                } => {
                    let state = sessions.target_state(session_id).map_err(|error| {
                        normalize_terminal_target_lookup_error(session_id, error)
                    })?;
                    if state.terminal_kind != SessionTerminalKind::Remote
                        || state.status != SessionStatus::Connected
                        || state.identity.host != *host
                        || state.identity.port != *port
                        || state.identity.username != *username
                    {
                        return Err(terminal_target_unavailable(
                            "the frozen remote terminal is disconnected or its identity changed",
                        ));
                    }
                    runtime.terminal_remote_visible_command_route(session_id)?
                }
                _ => return Err("terminal command requires a frozen host target".into()),
            };
            Some(route)
        } else {
            None
        };
        let (native_name, arguments) = if elevated_command {
            (
                "exec_command".into(),
                normalize_sudo_operation(database, &request.model_call.arguments, &target)?,
            )
        } else {
            normalize_arguments(&request, &target, visible_route, direct_lifecycle_required)
                .map_err(|error| {
                    if error
                        == "TERMINAL_VISIBLE_COMMAND_UNAVAILABLE: cooperative terminal execution is not available"
                        && matches!(
                            &target,
                            AgentToolTargetNative::Remote { session_id, .. }
                                if sessions.vim_bridge_attached(session_id)
                        )
                    {
                        "TERMINAL_VISIBLE_COMMAND_UNAVAILABLE: cooperative terminal execution is not available while an attached Vim/Neovim editor occupies the foreground terminal. Use inspect_vim_buffer, insert_vim_text, save_vim_buffer, or close_vim_editor to work with the live editor instead of running shell commands.".into()
                    } else {
                        error
                    }
                })?
        };
        let elevated = native_name == "exec_command" && arguments["elevated"] == json!(true);
        let internal_call_id = stable_native_id(
            "call",
            &format!(
                "{}\0{}\0{}",
                request.session_id, request.step_id, request.model_call.call_id
            ),
        );
        let prepared = runtime.prepare_authorization(
            NativeExecutionContext {
                #[cfg(windows)]
                windows_sandbox_required: windows_sandbox,
                #[cfg(target_os = "macos")]
                mac_sandbox_required: mac_sandbox,
                bound_terminal_surface: request.execution_surface
                    == super::AgentExecutionSurface::BoundTerminal,
                request: frozen_request,
                turn_id: request.turn_id.clone(),
                step_id: request.step_id.clone(),
            },
            AgentAuthorizeCallRequestNative {
                request_id: native_request_id,
                call_id: internal_call_id,
                tool_name: native_name.clone(),
                arguments,
                target,
                ttl_ms: Some(native_approval_ttl_ms(&request.session_id)),
            },
            sessions,
            database,
            credentials,
            known_hosts_path,
        )?;
        if sandbox.as_ref().map(|b| &b.digest) != prepared.sandbox.as_ref().map(|b| &b.digest) {
            return Err("SANDBOX_POLICY_CHANGED: request fresh authorization".into());
        }
        let descriptor = runtime.tool(&native_name)?.descriptor.clone();
        let effect = effect_from_native(prepared.effect.kind);
        let token = format!("prepared-{}", Uuid::new_v4().simple());
        let mut call = RecordedToolCall {
            call_id: request.model_call.call_id.clone(),
            provider_call_id: request.model_call.provider_call_id.clone(),
            name: request.model_call.name.clone(),
            native_name: Some(native_name.clone()),
            arguments: if is_model_process_tool(&request.model_call.name) {
                super::model::recorded_tool_arguments(
                    &request.model_call.name,
                    &request.model_call.arguments,
                )
            } else {
                recorded_native_arguments(&native_name, &prepared.call.arguments)
            },
            title: Some(native_name.clone()),
            effect: Some(effect),
            target: Some(request.target.clone()),
        };
        if scratch_scope {
            call.arguments["fileScope"] = json!("scratch");
        }
        if let Some(binding) = &prepared.sandbox {
            call.arguments["connectionPolicyBinding"] = json!(binding.digest);
            if binding.state.policy.is_some() {
                call.arguments["sandboxExecutor"] = json!("bubblewrapV1");
            }
        }
        #[cfg(windows)]
        if let Some(digest) = &prepared.windows_sandbox_digest {
            call.arguments["sandboxExecutor"] = json!(super::native::windows_sandbox::EXECUTOR);
            call.arguments["connectionPolicyBinding"] = json!(digest);
        }
        #[cfg(target_os = "macos")]
        if let Some(binding) = &prepared.mac_sandbox {
            call.arguments["sandboxExecutor"] = json!(super::native::mac_sandbox::EXECUTOR);
            call.arguments["connectionPolicyBinding"] = json!(binding.digest);
        }
        #[cfg(all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ))]
        if let Some(digest) = prepared.desktop_sandbox_digest() {
            call.arguments["sandboxExecutor"] =
                json!(super::native::MAC_SANDBOX_ACCEPTANCE_EXECUTOR);
            call.arguments["connectionPolicyBinding"] = json!(digest);
        }
        let expires_at_unix_ms =
            current_unix_ms().saturating_add(native_approval_ttl_ms(&request.session_id));
        let preparation = NativeToolPreparation {
            token: token.clone(),
            call,
            requires_approval: prepared.requires_native_confirmation,
            prompt: prepared.native_prompt.clone(),
            expires_at_unix_ms,
            idempotency: match descriptor.idempotency {
                _ if elevated => NativeToolIdempotency::No,
                ToolIdempotencyNative::Yes => NativeToolIdempotency::Yes,
                ToolIdempotencyNative::No => NativeToolIdempotency::No,
                ToolIdempotencyNative::Conditional => NativeToolIdempotency::Conditional,
            },
            parallel: descriptor.parallel,
            exclusive: elevated
                || descriptor.max_concurrency == 1
                || matches!(
                    effect,
                    AgentSessionEffect::StateChange
                        | AgentSessionEffect::Destructive
                        | AgentSessionEffect::ExternalSideEffect
                ),
        };
        let replaced = self
            .prepared
            .lock()
            .map_err(|_| "native prepared-call registry is unavailable".to_string())?
            .insert(
                token,
                PreparedNativeCall {
                    authorization: PreparedAuthorization::Tool(Box::new(prepared)),
                    public_call_id: request.model_call.call_id,
                    public_name: request.model_call.name,
                    native_name,
                    target_id: request.target.target_id,
                    effect,
                    started_at_unix_ms: current_unix_ms(),
                    scratch: scratch.take(),
                    model_arguments: original_arguments,
                },
            );
        if replaced.is_some() {
            return Err("native prepared-call token collision".into());
        }
        Ok(preparation)
    }

    fn execute(
        &self,
        token: &str,
        approved: bool,
        cancellation: CancellationToken,
    ) -> Result<NativeToolResult, String> {
        self.execute_with_runner_journal(token, approved, cancellation, None)
    }

    fn execute_with_runner_journal(
        &self,
        token: &str,
        approved: bool,
        cancellation: CancellationToken,
        journal: Option<super::RunnerDispatchJournal>,
    ) -> Result<NativeToolResult, String> {
        let mut stored = self
            .prepared
            .lock()
            .map_err(|_| "native prepared-call registry is unavailable".to_string())?
            .remove(token)
            .ok_or_else(|| "native prepared call is unknown or already consumed".to_string())?;
        if cancellation.is_cancelled() {
            return Ok(cancelled_result(&stored));
        }
        let runtime = &self.engine;
        let sessions = &self.services.sessions;
        let database = &self.services.database;
        let credentials = &self.services.credentials;
        self.configure(runtime)?;
        let known_hosts_path = &self.services.known_hosts_path;
        match stored.authorization {
            PreparedAuthorization::Tool(prepared) => {
                if let Some(binding) = &prepared.sandbox {
                    binding.check(database, known_hosts_path)?;
                }
                let native_request_id = prepared.call.request_id.clone();
                let native_call_id = prepared.call.call_id.clone();
                let native_tool_name = prepared.call.tool_name.clone();
                let native_target = prepared.call.target.clone();
                let grant = runtime.issue_prepared_authorization(&prepared, approved)?;
                #[cfg(all(
                    feature = "native-input-acceptance",
                    debug_assertions,
                    target_os = "macos",
                    target_arch = "aarch64"
                ))]
                if std::env::var("SHELLSPAN_ACCEPTANCE_SUBMISSION_SCENARIO").as_deref()
                    == Ok("permission-mismatch")
                {
                    crate::commands::terminal_acceptance_directory()?;
                    let owner = &prepared.context.request.user_session_id;
                    if !crate::terminal_command::acceptance_trace::enabled()
                        || stored.public_name != "run_terminal_command"
                        || !owner.starts_with("phase3-submission-")
                        || !matches!(prepared.call.target, AgentToolTargetNative::Local { .. })
                    {
                        return Err("TERMINAL_ACCEPTANCE_EXACT_PERMISSION_CASE_REQUIRED".into());
                    }
                    runtime.revoke_capability(&grant.capability_id)?;
                    crate::terminal_command::acceptance_trace::record(
                        "native-capability-revoked-for-case",
                        serde_json::json!({
                            "sessionId":owner,
                            "nativeRequestId":native_request_id,"nativeCallId":native_call_id,
                            "publicCallId":stored.public_call_id,
                            "capabilitySha256":crate::terminal_command::protocol::sha(&grant.capability_id)
                        }),
                    )?;
                }
                if cancellation.is_cancelled() {
                    let _ = runtime.revoke_capability(&grant.capability_id);
                    return Ok(NativeToolResult {
                        call_id: stored.public_call_id,
                        native_name: stored.native_name,
                        target_id: stored.target_id,
                        effect: stored.effect,
                        status: AgentToolResultStatus::Cancelled,
                        summary: "native tool execution was cancelled before dispatch".into(),
                        data: None,
                        duration_ms: Some(
                            current_unix_ms().saturating_sub(stored.started_at_unix_ms),
                        ),
                        evidence_refs: Vec::new(),
                        artifacts: Vec::new(),
                    });
                }
                if cancellation.is_cancelled() {
                    let _ = runtime.revoke_capability(&grant.capability_id);
                    return Ok(NativeToolResult {
                        call_id: stored.public_call_id,
                        native_name: stored.native_name,
                        target_id: stored.target_id,
                        effect: stored.effect,
                        status: AgentToolResultStatus::Cancelled,
                        summary: "native tool execution was cancelled before dispatch".into(),
                        data: None,
                        duration_ms: Some(
                            current_unix_ms().saturating_sub(stored.started_at_unix_ms),
                        ),
                        evidence_refs: Vec::new(),
                        artifacts: Vec::new(),
                    });
                }
                let call = AgentToolCallNative {
                    request_id: native_request_id,
                    call_id: native_call_id,
                    tool_name: native_tool_name,
                    arguments: grant.effective_arguments,
                    target: native_target,
                    capability_id: grant.capability_id,
                };
                if let Some(scratch) = stored.scratch.as_mut() {
                    scratch.dispatch()?;
                }
                let mut result = runtime.execute_tool(
                    &prepared.context,
                    call,
                    sessions,
                    database,
                    credentials,
                    known_hosts_path,
                    &cancellation,
                    journal,
                )?;
                if result.tool_name == "terminal_execute"
                    && result.status == AgentToolResultStatusNative::Uncertain
                {
                    if let Some(app) = &self.app {
                        match &prepared.call.target {
                            AgentToolTargetNative::Local { session_id, .. }
                            | AgentToolTargetNative::Remote { session_id, .. } => {
                                crate::commands::emit_terminal_integration_state(app, session_id);
                            }
                            _ => {}
                        }
                    }
                }
                let public_target_id = project_native_result_target(
                    &prepared.call.target,
                    &result.target_id,
                    if stored
                        .model_arguments
                        .get("fileScope")
                        .and_then(Value::as_str)
                        == Some("scratch")
                    {
                        prepared.call.target.target_id()
                    } else {
                        &stored.target_id
                    },
                )?;
                let public_target_id = if stored
                    .model_arguments
                    .get("fileScope")
                    .and_then(Value::as_str)
                    == Some("scratch")
                {
                    stored.target_id.clone()
                } else {
                    public_target_id
                };
                if matches!(
                    result.tool_name.as_str(),
                    "inspect_host" | "inspect_service" | "query_logs" | "diagnose_endpoint"
                ) {
                    if let Some(data) = result.data.as_mut() {
                        data["nativeCallId"] = json!(result.call_id);
                        data["evidenceRef"] = json!(stored.public_call_id);
                    }
                }
                let result_effect = result
                    .effects
                    .first()
                    .map(|effect| effect_from_native(effect.kind))
                    .unwrap_or(stored.effect);
                let mut public_result = NativeToolResult {
                    call_id: stored.public_call_id,
                    native_name: result.tool_name,
                    target_id: public_target_id,
                    effect: result_effect,
                    status: status_from_native(result.status),
                    summary: result.summary,
                    data: result.data,
                    duration_ms: Some(current_unix_ms().saturating_sub(stored.started_at_unix_ms)),
                    evidence_refs: result
                        .artifacts
                        .iter()
                        .map(|artifact| artifact.artifact_id.clone())
                        .collect(),
                    artifacts: result
                        .artifacts
                        .into_iter()
                        .map(|artifact| NativeToolArtifact {
                            media_type: Some(artifact.media_type.clone()),
                            sha256: Some(artifact.sha256.clone()),
                            artifact_id: artifact.artifact_id,
                            kind: format!("{:?}", artifact.kind).to_ascii_lowercase(),
                            title: stored.public_name.clone(),
                            size_bytes: Some(artifact.byte_length),
                        })
                        .collect(),
                };
                if let Some(scratch) = stored.scratch.as_mut() {
                    scratch.finish(&stored.public_name, &stored.model_arguments, &public_result)?;
                    if stored
                        .model_arguments
                        .get("fileScope")
                        .and_then(Value::as_str)
                        == Some("scratch")
                    {
                        if let Some(Value::Object(data)) = public_result.data.as_mut() {
                            data.insert("scratchRoot".into(), json!(scratch.root));
                            data.insert("fileScope".into(), json!("scratch"));
                            data.insert("temporary".into(), json!(true));
                        }
                    }
                }
                Ok(public_result)
            }
            PreparedAuthorization::Mcp(prepared) => {
                crate::sudo_policy::require_ordinary_remote_account(
                    database,
                    &prepared.call.target,
                )?;
                let grant = runtime.issue_prepared_mcp_authorization(&prepared, approved)?;
                if cancellation.is_cancelled() {
                    let _ = runtime.revoke_capability(&grant.capability_id);
                    return Ok(NativeToolResult {
                        call_id: stored.public_call_id,
                        native_name: stored.native_name,
                        target_id: stored.target_id,
                        effect: stored.effect,
                        status: AgentToolResultStatus::Cancelled,
                        summary: "native MCP execution was cancelled before dispatch".into(),
                        data: None,
                        duration_ms: Some(
                            current_unix_ms().saturating_sub(stored.started_at_unix_ms),
                        ),
                        evidence_refs: Vec::new(),
                        artifacts: Vec::new(),
                    });
                }
                let result = runtime.execute_mcp_call(
                    &prepared,
                    grant.capability_id,
                    credentials,
                    &cancellation,
                )?;
                Ok(NativeToolResult {
                    call_id: stored.public_call_id,
                    native_name: result.tool_name,
                    target_id: result.target_id,
                    effect: stored.effect,
                    status: status_from_native(result.status),
                    summary: result.summary,
                    data: result.data,
                    duration_ms: Some(current_unix_ms().saturating_sub(stored.started_at_unix_ms)),
                    evidence_refs: Vec::new(),
                    artifacts: Vec::new(),
                })
            }
        }
    }

    fn abandon(&self, token: &str) {
        if let Ok(mut prepared) = self.prepared.lock() {
            prepared.remove(token);
        }
    }

    fn cancel_task(&self, task_id: &str) -> Result<(), String> {
        let runtime = &self.engine;
        let processes = runtime.scratch_task_processes(task_id)?;
        let outcome = runtime.cancel_task(task_id, &self.services.sessions);
        let confirmed: Vec<_> = processes
            .into_iter()
            .filter_map(|process| {
                let snapshot = process.snapshot().ok()?;
                snapshot
                    .termination_confirmed
                    .then_some(snapshot.process_handle)
            })
            .collect();
        self.scratch.release_process_handles(&confirmed)?;
        outcome
    }
}

fn normalize_sudo_operation(
    database: &Database,
    arguments: &Value,
    target: &AgentToolTargetNative,
) -> Result<Value, String> {
    let args: SudoOperationArguments = serde_json::from_value(arguments.clone())
        .map_err(|_| "AGENT_SUDO_INVALID_ARGUMENTS: supply sudoOperationId, explanation and an optional timeoutMs")?;
    let policy = crate::sudo_policy::policy_for_target(database, target)?;
    let runner = policy
        .runner
        .ok_or("AGENT_SUDO_UNAVAILABLE: a trusted restricted SSH runner is required")?;
    let revision = policy
        .revision
        .ok_or("AGENT_SUDO_UNAVAILABLE: no elevated operations are configured")?;
    let operation = policy
        .operations
        .iter()
        .find(|op| op.id == args.sudo_operation_id)
        .ok_or("AGENT_SUDO_UNAVAILABLE: that operation is not configured for this SSH profile")?;
    Ok(omit_null_fields(json!({
        "command": operation.command,
        "explanation": args.explanation,
        "channel": "direct",
        "elevated": true,
        "sudoOperation": { "id": operation.id, "revision": revision, "runnerUsername": runner.username, "runnerPort": runner.port },
        "timeoutMs": args.timeout_ms,
    })))
}

fn normalize_arguments(
    request: &NativeToolRequest,
    target: &AgentToolTargetNative,
    visible_route: Option<TerminalVisibleCommandRoute>,
    direct_lifecycle_required: bool,
) -> Result<(String, Value), String> {
    super::model::reject_omitted_input_replay(
        &request.model_call.name,
        &request.model_call.arguments,
    )?;
    if request.model_call.name == "run_terminal_command" {
        let arguments: TerminalCommandArguments =
            serde_json::from_value(request.model_call.arguments.clone()).map_err(|error| {
                format!("run_terminal_command schema rejected arguments: {error}")
            })?;
        if arguments.command.trim().is_empty() {
            return Err(
                "run_terminal_command schema rejected command: it must not be empty".into(),
            );
        }
        if arguments
            .command
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
        {
            let recovery = terminal_command_recovery(target);
            return Err(format!(
                "run_terminal_command schema rejected command: unsupported control character; newlines and tabs are allowed; no command was executed; doNotRetry=true; {recovery}; use probe_http for target-loopback HTTP"
            ));
        }
        if arguments.command.len() > 8_192 {
            let recovery = terminal_command_recovery(target);
            return Err(format!(
                "run_terminal_command schema rejected command: {} UTF-8 bytes exceeds the 8192-byte maximum; doNotRetry=true; {recovery}; child Agents have the same limit",
                arguments.command.len(),
            ));
        }
        if arguments.explanation.trim().is_empty() {
            return Err(
                "run_terminal_command schema rejected explanation: it must not be empty".into(),
            );
        }
        if arguments.explanation.len() > 2_048 {
            return Err(format!(
                "run_terminal_command schema rejected explanation: {} UTF-8 bytes exceeds the 2048-byte maximum",
                arguments.explanation.len()
            ));
        }
        let cwd = match target {
            AgentToolTargetNative::Local { cwd, .. } => cwd.clone(),
            AgentToolTargetNative::Remote { .. } => None,
            _ => return Err("terminal command requires a frozen host target".into()),
        };
        let timeout_ms = arguments.timeout_ms;
        let background = arguments.background;
        if arguments.handoff_to_user
            && (background
                || request.execution_surface != super::AgentExecutionSurface::BoundTerminal
                || direct_lifecycle_required
                || terminal_command_requires_direct_lifecycle(request)?)
        {
            return Err("TERMINAL_HANDOFF_UNAVAILABLE: handoffToUser requires cooperative foreground execution in the bound terminal".into());
        }
        if !arguments.handoff_to_user {
            if let Some(editor) = detect_interactive_fullscreen_editor(&arguments.command) {
                let handoff_eligible = request.execution_surface
                    == super::AgentExecutionSurface::BoundTerminal
                    && !background
                    && !direct_lifecycle_required
                    && !terminal_command_requires_direct_lifecycle(request)?
                    && request.target.local_sandbox_required.is_none()
                    && request.target.remote_sandbox_required != Some(true);
                if handoff_eligible {
                    if matches!(target, AgentToolTargetNative::Remote { .. })
                        && matches!(editor, "vim" | "nvim")
                    {
                        return Err(format!(
                            "TERMINAL_INTERACTIVE_EDITOR_HANDOFF_REQUIRED: launching interactive `{editor}` without handoffToUser=true will time out and lock the terminal; no command was executed. Use file tools (write_file, edit_file, apply_patch) to create or edit files directly. To open `{editor}` interactively in the bound SSH terminal (including before using inspect_vim_buffer, insert_vim_text, or save_vim_buffer), re-run run_terminal_command with handoffToUser=true and pass -S \"$SHELLSPAN_VIM_BRIDGE\" before file paths unless using clean or debugging flags."
                        ));
                    }
                    return Err(format!(
                        "TERMINAL_INTERACTIVE_EDITOR_HANDOFF_REQUIRED: launching interactive `{editor}` without handoffToUser=true will time out and lock the terminal; no command was executed. Use file tools (write_file, edit_file, apply_patch) to create or edit files directly, or re-run run_terminal_command with handoffToUser=true to open `{editor}` interactively in the bound terminal."
                    ));
                }
                return Err(format!(
                    "TERMINAL_INTERACTIVE_EDITOR_UNSUPPORTED: interactive `{editor}` cannot run in background, Direct, sandboxed, or directRequired execution; no command was executed. Use file tools (write_file, edit_file, apply_patch) or non-interactive commands instead."
                ));
            }
        }
        if !arguments.handoff_to_user
            && !background
            && request.execution_surface == super::AgentExecutionSurface::BoundTerminal
            && !direct_lifecycle_required
            && !terminal_command_requires_direct_lifecycle(request)?
        {
            if let Some(pager) = detect_terminal_pager_command(&arguments.command) {
                return Err(format!(
                    "TERMINAL_PAGER_COMMAND_UNSUPPORTED: `{}` writes directly to the bound terminal and would open an interactive pager (blocking until timeout and locking the terminal); no command was executed. {}",
                    pager.command, pager.guidance
                ));
            }
        }
        return match request.execution_surface {
            super::AgentExecutionSurface::Direct => Ok((
                "exec_command".into(),
                omit_null_fields(json!({
                    "command": arguments.command,
                    "explanation": arguments.explanation,
                    "channel": "direct",
                    "cwd": cwd,
                    "background": background,
                    "elevated": false,
                    "timeoutMs": timeout_ms
                })),
            )),
            super::AgentExecutionSurface::BoundTerminal
                if direct_lifecycle_required || terminal_command_requires_direct_lifecycle(request)? => Err(
                    "TERMINAL_DIRECT_REQUIRED: this request requires an independent process lifecycle; no command was executed; explicitly switch the session to direct before retrying".into(),
                ),
            super::AgentExecutionSurface::BoundTerminal
                if bound_background_uses_independent_exec(request, target) =>
            {
                Ok((
                    "exec_command".into(),
                    omit_null_fields(json!({
                        "command": arguments.command,
                        "explanation": arguments.explanation,
                        "channel": "direct",
                        "cwd": cwd,
                        "background": true,
                        "elevated": false,
                        "timeoutMs": timeout_ms
                    })),
                ))
            }
            super::AgentExecutionSurface::BoundTerminal => match visible_route
                .unwrap_or(TerminalVisibleCommandRoute::Unavailable)
            {
                TerminalVisibleCommandRoute::TerminalExecute => Ok((
                    "terminal_execute".into(),
                    omit_null_fields(json!({
                        "command": arguments.command,
                        "explanation": arguments.explanation,
                        "background": background.then_some(true),
                        "handoffToUser": arguments.handoff_to_user.then_some(true),
                        "timeoutMs": timeout_ms
                    })),
                )),
                TerminalVisibleCommandRoute::Unavailable => Err(
                    "TERMINAL_VISIBLE_COMMAND_UNAVAILABLE: cooperative terminal execution is not available"
                        .into(),
                ),
            },
        };
    }
    match request.model_call.name.as_str() {
        "exec_command" if request.model_call.arguments["elevated"] == json!(true)
            || request.model_call.arguments.get("sudoOperation").is_some() =>
        {
            Err("AGENT_SUDO_UNAVAILABLE: request a configured sudoOperationId in run_terminal_command".into())
        }
        "exec_command" if request.execution_surface == super::AgentExecutionSurface::BoundTerminal => {
            Err("TERMINAL_DIRECT_REQUIRED: exec_command requires an explicitly selected direct session; no command was executed; use run_terminal_command for the bound terminal".into())
        }
        "write_process_input" => {
            let value = serde_json::from_value::<WriteProcessInputArguments>(
                request.model_call.arguments.clone(),
            )
            .map_err(|error| format!("write_process_input schema rejected arguments: {error}"))?;
            let _process_handle = value.process_handle;
            Ok((
                "write_stdin".into(),
                omit_null_fields(json!({ "input": value.input, "close": value.close })),
            ))
        }
        "wait_process" => {
            let value = serde_json::from_value::<WaitProcessModelArguments>(
                request.model_call.arguments.clone(),
            )
            .map_err(|error| format!("wait_process schema rejected arguments: {error}"))?;
            let _process_handle = value.process_handle;
            Ok((
                "wait_process".into(),
                omit_null_fields(json!({
                    "timeoutMs": value.timeout_ms,
                    "maxOutputBytes": value.max_output_bytes
                })),
            ))
        }
        "kill_process" => {
            let value = serde_json::from_value::<KillProcessModelArguments>(
                request.model_call.arguments.clone(),
            )
            .map_err(|error| format!("kill_process schema rejected arguments: {error}"))?;
            let _process_handle = value.process_handle;
            Ok((
                "kill_process".into(),
                omit_null_fields(json!({ "signal": value.signal, "timeoutMs": value.timeout_ms })),
            ))
        }
        "read_terminal" | "write_terminal_input" | "wait_terminal"
            if request.execution_surface != super::AgentExecutionSurface::BoundTerminal =>
        {
            Err("interactive terminal tools require a bound-terminal Session".into())
        }
        name if crate::terminal_vim_bridge::is_tool(name) => {
            if request.execution_surface != super::AgentExecutionSurface::BoundTerminal || request.target.kind != "remote" {
                return Err("Vim buffer tools require a bound SSH terminal".into());
            }
            Ok((name.into(), request.model_call.arguments.clone()))
        }
        "list_directory" | "search_text" => {
            let mut arguments = request.model_call.arguments.clone();
            if let Some(object) = arguments.as_object_mut() {
                let needs_default = match object.get("path") {
                    None | Some(Value::Null) => true,
                    Some(Value::String(value)) => matches!(value.trim(), "" | "./"),
                    _ => false,
                };
                if needs_default {
                    object.insert("path".into(), json!("."));
                }
            }
            Ok((request.model_call.name.clone(), arguments))
        }
        "exec_command"
        | "inspect_host"
        | "inspect_service"
        | "query_logs"
        | "diagnose_endpoint"
        | "terminal_execute"
        | "probe_http"
        | "read_terminal"
        | "write_terminal_input"
        | "wait_terminal"
        | "read_file"
        | "write_file"
        | "edit_file"
        | "apply_patch"
        | "trash_file"
        | "transfer_file" => Ok((
            request.model_call.name.clone(),
            request.model_call.arguments.clone(),
        )),
        _ => Err("model requested a tool outside the Agent Runtime native registry".into()),
    }
}

fn terminal_command_recovery(target: &AgentToolTargetNative) -> &'static str {
    match target {
        AgentToolTargetNative::Local { cwd: Some(_), .. }
        | AgentToolTargetNative::Remote {
            profile_id: Some(_),
            root_path: Some(_),
            ..
        } => "suggestedTool=write_file; do not use cat, echo, heredocs, or terminal commands for file content; use write_file for files up to 128 KiB and bounded read_file plus edit_file or apply_patch increments for larger files",
        _ => "suggestedAction=split_bounded_commands; use smaller complete scripts below the limit; native file tools require a filesystem root and remote Direct execution requires a credential-backed profile",
    }
}

fn recorded_native_arguments(tool_name: &str, arguments: &Value) -> Value {
    super::model::recorded_tool_arguments(tool_name, arguments)
}

fn native_success_criteria(goal: &str, criteria: &[String]) -> Vec<String> {
    if !criteria.is_empty() {
        return criteria.to_vec();
    }
    if goal.len() <= 2_048 {
        vec![goal.to_owned()]
    } else {
        // The full goal remains in AgentRequestNative.goal. Refer to it rather
        // than duplicating it into a field with a smaller wire-contract limit.
        vec!["Complete the goal preserved in this frozen request.".into()]
    }
}

fn omit_null_fields(mut value: Value) -> Value {
    if let Value::Object(fields) = &mut value {
        fields.retain(|_, value| !value.is_null());
    }
    value
}

fn bound_background_uses_independent_exec(
    request: &NativeToolRequest,
    target: &AgentToolTargetNative,
) -> bool {
    request.execution_surface == super::AgentExecutionSurface::BoundTerminal
        && request.model_call.name == "run_terminal_command"
        && request
            .model_call
            .arguments
            .get("background")
            .and_then(Value::as_bool)
            == Some(true)
        && request
            .model_call
            .arguments
            .get("handoffToUser")
            .and_then(Value::as_bool)
            != Some(true)
        && request
            .model_call
            .arguments
            .get("sudoOperationId")
            .is_none()
        && matches!(
            target,
            AgentToolTargetNative::Local { .. }
                | AgentToolTargetNative::Remote {
                    profile_id: Some(_),
                    ..
                }
        )
}

fn terminal_command_requires_direct_lifecycle(request: &NativeToolRequest) -> Result<bool, String> {
    if request.model_call.name != "run_terminal_command" {
        return Ok(false);
    }
    let arguments: TerminalCommandArguments =
        serde_json::from_value(request.model_call.arguments.clone())
            .map_err(|error| format!("run_terminal_command schema rejected arguments: {error}"))?;
    if request.execution_surface == super::AgentExecutionSurface::BoundTerminal {
        let independent_background = arguments.background
            && !arguments.handoff_to_user
            && (request.target.kind == "local"
                || (request.target.kind == "remote" && request.target.profile_id.is_some()));
        if !independent_background {
            super::validate_visible_command_input(&arguments.command)?;
        }
        return Ok(arguments.lifecycle_trust == TerminalLifecycleTrust::DirectRequired);
    }
    Ok(arguments.background || arguments.lifecycle_trust == TerminalLifecycleTrust::DirectRequired)
}

#[derive(Debug, Clone)]
struct ShellWord {
    text: String,
    raw: String,
    quoted: bool,
}

#[derive(Debug)]
struct HeredocDelimiter {
    delimiter: String,
    strip_tabs: bool,
}

fn is_shell_assignment(word: &ShellWord) -> bool {
    let Some((name, _)) = word.raw.split_once('=') else {
        return false;
    };
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

fn is_vim_bridge_var(value: &str) -> bool {
    matches!(
        value.trim(),
        "$SHELLSPAN_VIM_BRIDGE" | "${SHELLSPAN_VIM_BRIDGE}"
    )
}

fn classify_redirection(word: &str) -> Option<(bool, bool)> {
    // Returns Some((is_stdin_redirection, needs_target_word)).
    let trimmed = word.trim_start_matches(|ch: char| ch.is_ascii_digit());
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("<<<") {
        return Some((true, rest.is_empty()));
    }
    if let Some(rest) = trimmed.strip_prefix("<<-") {
        return Some((true, rest.is_empty()));
    }
    if let Some(rest) = trimmed.strip_prefix("<<") {
        return Some((true, rest.is_empty()));
    }
    if let Some(rest) = trimmed.strip_prefix("<&") {
        return Some((true, rest.is_empty()));
    }
    if let Some(rest) = trimmed.strip_prefix("<>") {
        return Some((false, rest.is_empty()));
    }
    if let Some(rest) = trimmed.strip_prefix('<') {
        return Some((true, rest.is_empty()));
    }
    if let Some(rest) = trimmed
        .strip_prefix("&>>")
        .or_else(|| trimmed.strip_prefix("&>"))
        .or_else(|| trimmed.strip_prefix(">>"))
        .or_else(|| trimmed.strip_prefix(">|"))
        .or_else(|| trimmed.strip_prefix(">&"))
        .or_else(|| trimmed.strip_prefix('>'))
    {
        return Some((false, rest.is_empty()));
    }
    None
}

fn redirection_inline_target(word: &str) -> Option<&str> {
    let trimmed = word.trim_start_matches(|ch: char| ch.is_ascii_digit());
    let rest = trimmed
        .strip_prefix("<<<")
        .or_else(|| trimmed.strip_prefix("<<-"))
        .or_else(|| trimmed.strip_prefix("<<"))
        .or_else(|| trimmed.strip_prefix("<&"))
        .or_else(|| trimmed.strip_prefix('<'))?;
    (!rest.is_empty()).then_some(rest)
}

struct ShellSegment {
    piped_in: bool,
    piped_out: bool,
    words: Vec<ShellWord>,
}

fn split_line_segments(
    line: &str,
    heredocs: &mut Vec<HeredocDelimiter>,
    single_quote: &mut bool,
    double_quote: &mut bool,
) -> Vec<ShellSegment> {
    let mut segments: Vec<ShellSegment> = Vec::new();
    let mut words: Vec<ShellWord> = Vec::new();
    let mut current = String::new();
    let mut current_raw = String::new();
    let mut current_quoted = *single_quote || *double_quote;
    let mut in_word = *single_quote || *double_quote;
    let mut piped_in = false;
    let mut escaped = false;
    let mut pending_heredoc: Option<bool> = None;

    let flush_word = |words: &mut Vec<ShellWord>,
                      current: &mut String,
                      current_raw: &mut String,
                      current_quoted: &mut bool,
                      in_word: &mut bool,
                      pending_heredoc: &mut Option<bool>,
                      heredocs: &mut Vec<HeredocDelimiter>| {
        if *in_word {
            let text = std::mem::take(current);
            let raw = std::mem::take(current_raw);
            let quoted = *current_quoted;
            *current_quoted = false;
            *in_word = false;
            if let Some(strip_tabs) = pending_heredoc.take() {
                if !text.is_empty() {
                    heredocs.push(HeredocDelimiter {
                        delimiter: text.clone(),
                        strip_tabs,
                    });
                }
            } else {
                let raw_trimmed = raw.trim_start_matches(|ch: char| ch.is_ascii_digit());
                let text_trimmed = text.trim_start_matches(|ch: char| ch.is_ascii_digit());
                if raw_trimmed.starts_with("<<-") {
                    let rest = text_trimmed.strip_prefix("<<-").unwrap_or("");
                    if rest.is_empty() {
                        *pending_heredoc = Some(true);
                    } else {
                        heredocs.push(HeredocDelimiter {
                            delimiter: rest.to_string(),
                            strip_tabs: true,
                        });
                    }
                } else if raw_trimmed.starts_with("<<") && !raw_trimmed.starts_with("<<<") {
                    let rest = text_trimmed.strip_prefix("<<").unwrap_or("");
                    if rest.is_empty() {
                        *pending_heredoc = Some(false);
                    } else {
                        heredocs.push(HeredocDelimiter {
                            delimiter: rest.to_string(),
                            strip_tabs: false,
                        });
                    }
                }
            }
            words.push(ShellWord { text, raw, quoted });
        }
    };

    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        if escaped {
            current.push(ch);
            current_raw.push(ch);
            in_word = true;
            escaped = false;
            continue;
        }
        if *single_quote {
            current_raw.push(ch);
            if ch == '\'' {
                *single_quote = false;
            } else {
                current.push(ch);
            }
            in_word = true;
            continue;
        }
        if *double_quote {
            current_raw.push(ch);
            if ch == '"' {
                *double_quote = false;
            } else if ch == '\\' {
                if let Some(&next) = chars.peek() {
                    if matches!(next, '"' | '\\' | '$' | '`') {
                        chars.next();
                        current.push(next);
                        current_raw.push(next);
                    } else {
                        current.push('\\');
                    }
                } else {
                    current.push('\\');
                }
            } else {
                current.push(ch);
            }
            in_word = true;
            continue;
        }
        match ch {
            '\\' => {
                escaped = true;
                current_raw.push(ch);
                in_word = true;
            }
            '\'' => {
                *single_quote = true;
                current_quoted = true;
                current_raw.push(ch);
                in_word = true;
            }
            '"' => {
                *double_quote = true;
                current_quoted = true;
                current_raw.push(ch);
                in_word = true;
            }
            '#' if !in_word => break,
            c if c.is_ascii_whitespace() => {
                flush_word(
                    &mut words,
                    &mut current,
                    &mut current_raw,
                    &mut current_quoted,
                    &mut in_word,
                    &mut pending_heredoc,
                    heredocs,
                );
            }
            ';' => {
                flush_word(
                    &mut words,
                    &mut current,
                    &mut current_raw,
                    &mut current_quoted,
                    &mut in_word,
                    &mut pending_heredoc,
                    heredocs,
                );
                if !words.is_empty() {
                    segments.push(ShellSegment {
                        piped_in,
                        piped_out: false,
                        words: std::mem::take(&mut words),
                    });
                }
                piped_in = false;
            }
            '|' => {
                if chars.peek() == Some(&'|') {
                    chars.next();
                    flush_word(
                        &mut words,
                        &mut current,
                        &mut current_raw,
                        &mut current_quoted,
                        &mut in_word,
                        &mut pending_heredoc,
                        heredocs,
                    );
                    if !words.is_empty() {
                        segments.push(ShellSegment {
                            piped_in,
                            piped_out: false,
                            words: std::mem::take(&mut words),
                        });
                    }
                    piped_in = false;
                } else if in_word && current.ends_with('>') {
                    current.push('|');
                    current_raw.push('|');
                } else {
                    flush_word(
                        &mut words,
                        &mut current,
                        &mut current_raw,
                        &mut current_quoted,
                        &mut in_word,
                        &mut pending_heredoc,
                        heredocs,
                    );
                    if !words.is_empty() {
                        segments.push(ShellSegment {
                            piped_in,
                            piped_out: true,
                            words: std::mem::take(&mut words),
                        });
                    }
                    piped_in = true;
                }
            }
            '&' => {
                if chars.peek() == Some(&'&') {
                    chars.next();
                    flush_word(
                        &mut words,
                        &mut current,
                        &mut current_raw,
                        &mut current_quoted,
                        &mut in_word,
                        &mut pending_heredoc,
                        heredocs,
                    );
                    if !words.is_empty() {
                        segments.push(ShellSegment {
                            piped_in,
                            piped_out: false,
                            words: std::mem::take(&mut words),
                        });
                    }
                    piped_in = false;
                } else if chars.peek() == Some(&'>')
                    || (in_word && (current.ends_with('>') || current.ends_with('<')))
                {
                    current.push('&');
                    current_raw.push('&');
                    in_word = true;
                } else {
                    flush_word(
                        &mut words,
                        &mut current,
                        &mut current_raw,
                        &mut current_quoted,
                        &mut in_word,
                        &mut pending_heredoc,
                        heredocs,
                    );
                    if !words.is_empty() {
                        segments.push(ShellSegment {
                            piped_in,
                            piped_out: false,
                            words: std::mem::take(&mut words),
                        });
                    }
                    piped_in = false;
                }
            }
            other => {
                current.push(other);
                current_raw.push(other);
                in_word = true;
            }
        }
    }
    flush_word(
        &mut words,
        &mut current,
        &mut current_raw,
        &mut current_quoted,
        &mut in_word,
        &mut pending_heredoc,
        heredocs,
    );
    if !words.is_empty() {
        segments.push(ShellSegment {
            piped_in,
            piped_out: false,
            words,
        });
    }
    segments
}

fn check_segment_interactive_editor(words: &[ShellWord]) -> Option<&'static str> {
    let mut clean: Vec<&ShellWord> = Vec::with_capacity(words.len());
    let mut index = 0usize;
    while index < words.len() {
        let word = &words[index];
        if !word.raw.starts_with(['\'', '"', '\\']) {
            if let Some((is_stdin, needs_target)) = classify_redirection(&word.text) {
                if is_stdin {
                    let target = if needs_target {
                        words.get(index + 1).map(|w| w.text.as_str())
                    } else {
                        redirection_inline_target(&word.text)
                    };
                    if target != Some("/dev/tty") {
                        return None;
                    }
                }
                index += if needs_target { 2 } else { 1 };
                continue;
            }
        }
        clean.push(word);
        index += 1;
    }

    let mut pos = 0usize;
    while pos < clean.len() {
        if !clean[pos].quoted
            && matches!(
                clean[pos].text.as_str(),
                "then" | "do" | "else" | "elif" | "!" | "time" | "{"
            )
        {
            pos += 1;
            continue;
        }
        if is_shell_assignment(clean[pos]) {
            pos += 1;
            continue;
        }
        break;
    }

    loop {
        let head = clean.get(pos)?;
        if head.quoted {
            break;
        }
        match head.text.as_str() {
            "command" => {
                pos += 1;
                while let Some(arg) = clean.get(pos) {
                    if arg.quoted {
                        break;
                    }
                    match arg.text.as_str() {
                        "-v" | "-V" => return None,
                        "-p" => pos += 1,
                        "--" => {
                            pos += 1;
                            break;
                        }
                        _ => break,
                    }
                }
            }
            "exec" => {
                pos += 1;
                while let Some(arg) = clean.get(pos) {
                    if arg.quoted {
                        break;
                    }
                    match arg.text.as_str() {
                        "-c" | "-l" => pos += 1,
                        "-a" => pos += 2,
                        "--" => {
                            pos += 1;
                            break;
                        }
                        _ => break,
                    }
                }
            }
            "env" => {
                pos += 1;
                while let Some(arg) = clean.get(pos) {
                    if is_shell_assignment(arg) {
                        pos += 1;
                        continue;
                    }
                    if arg.quoted {
                        break;
                    }
                    match arg.text.as_str() {
                        "-i" | "-0" | "--ignore-environment" => pos += 1,
                        "-u" | "-C" => pos += 2,
                        "--" => {
                            pos += 1;
                            break;
                        }
                        _ => break,
                    }
                }
            }
            _ => break,
        }
    }

    let program = clean.get(pos)?.text.as_str();
    let basename = program.rsplit(['/', '\\']).next().unwrap_or(program);
    let args = &clean[pos + 1..];

    let editor = match basename {
        "vim" => "vim",
        "nvim" => "nvim",
        "vi" => "vi",
        "view" => "view",
        "vimdiff" => "vimdiff",
        "nano" => "nano",
        _ => return None,
    };

    if editor == "nano" {
        for arg in args {
            if arg.text == "--" {
                break;
            }
            if matches!(
                arg.text.as_str(),
                "-h" | "--help" | "-V" | "--version" | "-"
            ) {
                return None;
            }
        }
        return Some("nano");
    }

    let mut arg_index = 0usize;
    while arg_index < args.len() {
        let arg = args[arg_index].text.as_str();
        if arg == "--" {
            break;
        }
        if arg == "-"
            || arg.starts_with('+')
            || matches!(
                arg,
                "-e" | "-E"
                    | "-es"
                    | "-Es"
                    | "-h"
                    | "--help"
                    | "--version"
                    | "--headless"
                    | "--embed"
                    | "--serverlist"
            )
            || arg.starts_with("-s")
            || arg.starts_with("-c")
            || arg == "--cmd"
            || arg.starts_with("--cmd=")
            || arg.starts_with("--remote")
        {
            return None;
        }
        if arg == "-S" {
            let script = args.get(arg_index + 1)?;
            if is_vim_bridge_var(&script.text) {
                arg_index += 2;
                continue;
            }
            return None;
        }
        if let Some(script) = arg.strip_prefix("-S") {
            if is_vim_bridge_var(script) {
                arg_index += 1;
                continue;
            }
            return None;
        }
        if matches!(
            arg,
            "-u" | "-U" | "-Nu" | "-i" | "-T" | "-w" | "-W" | "-r" | "--startuptime" | "--listen"
        ) {
            arg_index += 2;
            continue;
        }
        arg_index += 1;
    }

    Some(editor)
}

/// Detects an interactive full-screen editor launch (such as `vim`, `nvim`, or `nano`)
/// that does not pass a scripted/non-interactive exit flag and would therefore block
/// until command timeout if submitted without `handoffToUser: true`.
pub(crate) fn detect_interactive_fullscreen_editor(command: &str) -> Option<&'static str> {
    let mut pending_heredocs: Vec<HeredocDelimiter> = Vec::new();
    let mut single_quote = false;
    let mut double_quote = false;
    for raw_line in command.lines() {
        let line = raw_line.trim_end_matches('\r');
        if !single_quote && !double_quote {
            if let Some(expected) = pending_heredocs.first() {
                let candidate = if expected.strip_tabs {
                    line.trim_start_matches('\t')
                } else {
                    line
                };
                if candidate == expected.delimiter {
                    pending_heredocs.remove(0);
                }
                continue;
            }
        }
        let started_quoted = single_quote || double_quote;
        let segments = split_line_segments(
            line,
            &mut pending_heredocs,
            &mut single_quote,
            &mut double_quote,
        );
        for (idx, segment) in segments.into_iter().enumerate() {
            if segment.piped_in || segment.piped_out || (started_quoted && idx == 0) {
                continue;
            }
            if let Some(editor) = check_segment_interactive_editor(&segment.words) {
                return Some(editor);
            }
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PagerCommandMatch {
    pub(crate) command: &'static str,
    pub(crate) guidance: &'static str,
}

#[derive(Default)]
struct PagerEnvState {
    pager_disabled: bool,
    git_pager_disabled: Option<bool>,
    systemd_pager_disabled: Option<bool>,
    man_pager_disabled: Option<bool>,
}

impl PagerEnvState {
    fn apply_assignment(&mut self, assignment: &str) {
        let Some((name, value)) = assignment.split_once('=') else {
            return;
        };
        let disabled = is_non_interactive_pager_value(value);
        match name {
            "PAGER" => self.pager_disabled = disabled,
            "GIT_PAGER" => self.git_pager_disabled = Some(disabled),
            "SYSTEMD_PAGER" => self.systemd_pager_disabled = Some(disabled),
            "MANPAGER" => self.man_pager_disabled = Some(disabled),
            _ => {}
        }
    }

    fn git_disabled(&self) -> bool {
        self.git_pager_disabled.unwrap_or(self.pager_disabled)
    }

    fn systemd_disabled(&self) -> bool {
        self.systemd_pager_disabled.unwrap_or(self.pager_disabled)
    }

    fn man_disabled(&self) -> bool {
        self.man_pager_disabled.unwrap_or(self.pager_disabled)
    }
}

fn is_non_interactive_pager_value(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return true;
    }
    let first = trimmed.split_whitespace().next().unwrap_or("");
    let basename = first.rsplit(['/', '\\']).next().unwrap_or(first);
    matches!(basename, "cat" | "true" | "head" | "tail")
}

fn is_stdout_file_redirection(word: &str) -> bool {
    if word.starts_with("&>>") || word.starts_with("&>") {
        return true;
    }
    let digits_len = word
        .bytes()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    let fd = &word[..digits_len];
    let rest = &word[digits_len..];
    if !(fd.is_empty() || fd == "1") {
        return false;
    }
    // Exclude fd duplication like `>&2` / `1>&2` which still writes to a terminal.
    if rest.starts_with(">&") {
        return false;
    }
    rest.starts_with(">>") || rest.starts_with(">|") || rest.starts_with('>')
}

fn check_segment_pager_command(
    segment: &ShellSegment,
    script_env: &mut PagerEnvState,
) -> Option<PagerCommandMatch> {
    let mut clean: Vec<&ShellWord> = Vec::with_capacity(segment.words.len());
    let mut stdout_redirected = segment.piped_out;
    let mut index = 0usize;
    while index < segment.words.len() {
        let word = &segment.words[index];
        if !word.raw.starts_with(['\'', '"', '\\']) {
            if let Some((_, needs_target)) = classify_redirection(&word.text) {
                if is_stdout_file_redirection(&word.text) {
                    stdout_redirected = true;
                }
                index += if needs_target { 2 } else { 1 };
                continue;
            }
        }
        clean.push(word);
        index += 1;
    }

    let mut pos = 0usize;
    let mut env_state = PagerEnvState {
        pager_disabled: script_env.pager_disabled,
        git_pager_disabled: script_env.git_pager_disabled,
        systemd_pager_disabled: script_env.systemd_pager_disabled,
        man_pager_disabled: script_env.man_pager_disabled,
    };
    while pos < clean.len() {
        if !clean[pos].quoted
            && matches!(
                clean[pos].text.as_str(),
                "then" | "do" | "else" | "elif" | "!" | "time" | "{"
            )
        {
            pos += 1;
            continue;
        }
        if is_shell_assignment(clean[pos]) {
            env_state.apply_assignment(&clean[pos].text);
            pos += 1;
            continue;
        }
        break;
    }

    // Track `export GIT_PAGER=cat` / `PAGER=cat` across subsequent lines in the same script.
    if pos == clean.len() {
        for word in &clean {
            if is_shell_assignment(word) {
                script_env.apply_assignment(&word.text);
            }
        }
        return None;
    }
    if !clean[pos].quoted && clean[pos].text == "export" {
        for arg in &clean[pos + 1..] {
            if is_shell_assignment(arg) {
                script_env.apply_assignment(&arg.text);
            }
        }
        return None;
    }

    if stdout_redirected {
        return None;
    }

    loop {
        let head = clean.get(pos)?;
        if head.quoted {
            break;
        }
        match head.text.as_str() {
            "command" => {
                pos += 1;
                while let Some(arg) = clean.get(pos) {
                    if arg.quoted {
                        break;
                    }
                    match arg.text.as_str() {
                        "-v" | "-V" => return None,
                        "-p" => pos += 1,
                        "--" => {
                            pos += 1;
                            break;
                        }
                        _ => break,
                    }
                }
            }
            "exec" => {
                pos += 1;
                while let Some(arg) = clean.get(pos) {
                    if arg.quoted {
                        break;
                    }
                    match arg.text.as_str() {
                        "-c" | "-l" => pos += 1,
                        "-a" => pos += 2,
                        "--" => {
                            pos += 1;
                            break;
                        }
                        _ => break,
                    }
                }
            }
            "env" => {
                pos += 1;
                while let Some(arg) = clean.get(pos) {
                    if is_shell_assignment(arg) {
                        env_state.apply_assignment(&arg.text);
                        pos += 1;
                        continue;
                    }
                    if arg.quoted {
                        break;
                    }
                    match arg.text.as_str() {
                        "-i" | "-0" | "--ignore-environment" => pos += 1,
                        "-u" | "-C" => pos += 2,
                        "--" => {
                            pos += 1;
                            break;
                        }
                        _ => break,
                    }
                }
            }
            "sudo" => {
                pos += 1;
                while let Some(arg) = clean.get(pos) {
                    if arg.quoted {
                        break;
                    }
                    if arg.text == "--" {
                        pos += 1;
                        break;
                    }
                    if matches!(arg.text.as_str(), "-u" | "-g" | "-h" | "-p" | "-C" | "-T") {
                        pos += 2;
                        continue;
                    }
                    if arg.text.starts_with('-') {
                        pos += 1;
                        continue;
                    }
                    if is_shell_assignment(arg) {
                        env_state.apply_assignment(&arg.text);
                        pos += 1;
                        continue;
                    }
                    break;
                }
            }
            _ => break,
        }
    }

    let program = clean.get(pos)?.text.as_str();
    let basename = program.rsplit(['/', '\\']).next().unwrap_or(program);
    let args = &clean[pos + 1..];

    match basename {
        "git" => check_git_pager(args, &env_state),
        "systemctl" => check_systemctl_pager(args, &env_state),
        "journalctl" => check_journalctl_pager(args, &env_state),
        "less" => check_direct_pager("less", args),
        "more" => check_direct_pager("more", args),
        "man" => check_man_pager(args, &env_state),
        _ => None,
    }
}

fn check_git_pager(args: &[&ShellWord], env_state: &PagerEnvState) -> Option<PagerCommandMatch> {
    if env_state.git_disabled() {
        return None;
    }
    let mut index = 0usize;
    let mut pager_disabled = false;
    let mut config_pairs: Vec<&str> = Vec::new();
    while index < args.len() {
        let arg = args[index].text.as_str();
        if matches!(arg, "--no-pager" | "-P") {
            pager_disabled = true;
            index += 1;
            continue;
        }
        if arg == "-c" {
            if let Some(pair) = args.get(index + 1) {
                config_pairs.push(pair.text.as_str());
            }
            index += 2;
            continue;
        }
        if let Some(pair) = arg.strip_prefix("-c") {
            config_pairs.push(pair);
            index += 1;
            continue;
        }
        if matches!(
            arg,
            "-C" | "--git-dir"
                | "--work-tree"
                | "--namespace"
                | "--super-prefix"
                | "--config-env"
                | "--exec-path"
        ) {
            index += 2;
            continue;
        }
        if matches!(arg, "-h" | "-v" | "--version") {
            return None;
        }
        if arg.starts_with('-') {
            index += 1;
            continue;
        }
        break;
    }
    if pager_disabled {
        return None;
    }
    let subcommand = args.get(index)?.text.as_str();
    if config_pairs
        .iter()
        .any(|pair| git_config_disables_pager(pair, subcommand))
    {
        return None;
    }
    let sub_args = &args[index + 1..];
    if sub_args.iter().any(|arg| arg.text == "-h") {
        return None;
    }
    let pages = match subcommand {
        "log" | "diff" | "show" | "blame" | "shortlog" | "reflog" | "grep" | "whatchanged" => true,
        "stash" => sub_args
            .first()
            .is_some_and(|first| matches!(first.text.as_str(), "show" | "list")),
        "branch" => git_branch_or_tag_lists(sub_args, true),
        "tag" => git_branch_or_tag_lists(sub_args, false),
        _ => false,
    };
    pages.then_some(PagerCommandMatch {
        command: "git",
        guidance: "Use `git --no-pager ...` (or pipe output such as `| head` / `| cat`) for bounded Git inspection.",
    })
}

fn git_config_disables_pager(pair: &str, subcommand: &str) -> bool {
    let Some((key, value)) = pair.split_once('=') else {
        return false;
    };
    let lower = key.trim().to_ascii_lowercase();
    if lower == "core.pager" {
        return is_non_interactive_pager_value(value);
    }
    lower.strip_prefix("pager.").is_some_and(|target| {
        target == subcommand.to_ascii_lowercase()
            && matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "false" | "0" | "off"
            )
    })
}

fn git_branch_or_tag_lists(args: &[&ShellWord], is_branch: bool) -> bool {
    let mut explicit_list = false;
    let mut has_positional = false;
    let mut index = 0usize;
    while index < args.len() {
        let arg = args[index].text.as_str();
        if arg == "--" {
            has_positional = index + 1 < args.len();
            break;
        }
        if is_branch
            && (matches!(
                arg,
                "-d" | "-D"
                    | "--delete"
                    | "-m"
                    | "-M"
                    | "--move"
                    | "-c"
                    | "-C"
                    | "--copy"
                    | "--show-current"
                    | "--set-upstream-to"
                    | "--unset-upstream"
                    | "--edit-description"
            ) || arg.starts_with("--set-upstream-to="))
        {
            return false;
        }
        if !is_branch && matches!(arg, "-d" | "--delete" | "-a" | "-s" | "-v" | "--verify") {
            return false;
        }
        if matches!(
            arg,
            "-l" | "--list" | "-a" | "--all" | "-r" | "--remotes" | "-v" | "-vv"
        ) {
            explicit_list = true;
            index += 1;
            continue;
        }
        if arg.starts_with('-') {
            index += 1;
            continue;
        }
        has_positional = true;
        break;
    }
    explicit_list || !has_positional
}

fn check_systemctl_pager(
    args: &[&ShellWord],
    env_state: &PagerEnvState,
) -> Option<PagerCommandMatch> {
    if env_state.systemd_disabled()
        || args.iter().any(|arg| {
            matches!(
                arg.text.as_str(),
                "--no-pager" | "-h" | "--help" | "--version"
            )
        })
    {
        return None;
    }
    let subcommand = args.iter().find(|arg| !arg.text.starts_with('-'));
    let pages = matches!(
        subcommand.map(|word| word.text.as_str()),
        None | Some(
            "status"
                | "cat"
                | "show"
                | "list-units"
                | "list-unit-files"
                | "list-sockets"
                | "list-timers"
                | "list-jobs"
                | "list-dependencies"
                | "list-machines",
        )
    );
    pages.then_some(PagerCommandMatch {
        command: "systemctl",
        guidance:
            "Pass `--no-pager` (e.g. `systemctl status --no-pager ...`) or use `inspect_service`.",
    })
}

fn check_journalctl_pager(
    args: &[&ShellWord],
    env_state: &PagerEnvState,
) -> Option<PagerCommandMatch> {
    if env_state.systemd_disabled()
        || args.iter().any(|arg| {
            matches!(
                arg.text.as_str(),
                "--no-pager" | "-h" | "--help" | "--version" | "-f" | "--follow"
            )
        })
    {
        return None;
    }
    Some(PagerCommandMatch {
        command: "journalctl",
        guidance: "Pass `--no-pager` with a bounded line limit (e.g. `journalctl --no-pager -n 100 ...`) or use `query_logs`.",
    })
}

fn check_direct_pager(command: &'static str, args: &[&ShellWord]) -> Option<PagerCommandMatch> {
    if args
        .iter()
        .any(|arg| matches!(arg.text.as_str(), "-h" | "--help" | "-V" | "--version"))
    {
        return None;
    }
    Some(PagerCommandMatch {
        command,
        guidance: "Use `read_file`, `search_text`, or bounded `head`/`tail`/`cat` instead of an interactive pager, or pass `handoffToUser=true` if the user asked to browse interactively.",
    })
}

fn check_man_pager(args: &[&ShellWord], env_state: &PagerEnvState) -> Option<PagerCommandMatch> {
    if env_state.man_disabled() {
        return None;
    }
    let mut index = 0usize;
    while index < args.len() {
        let arg = args[index].text.as_str();
        if matches!(
            arg,
            "-h" | "--help"
                | "-V"
                | "--version"
                | "-w"
                | "--where"
                | "-f"
                | "--whatis"
                | "-k"
                | "--apropos"
        ) {
            return None;
        }
        if arg == "-P" || arg == "--pager" {
            if args
                .get(index + 1)
                .is_some_and(|val| is_non_interactive_pager_value(&val.text))
            {
                return None;
            }
            index += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--pager=") {
            if is_non_interactive_pager_value(val) {
                return None;
            }
        }
        index += 1;
    }
    Some(PagerCommandMatch {
        command: "man",
        guidance: "Use `PAGER=cat man ...` (or pipe through `| col -bx | head`) instead of opening an interactive pager.",
    })
}

/// Detects commands that write directly to the bound terminal TTY and would open
/// an interactive pager (such as `git log` without `--no-pager`, `systemctl status`,
/// `journalctl`, `less`, `more`, or `man`) unless output is piped/redirected or
/// paging is explicitly disabled.
pub(crate) fn detect_terminal_pager_command(command: &str) -> Option<PagerCommandMatch> {
    let mut pending_heredocs: Vec<HeredocDelimiter> = Vec::new();
    let mut single_quote = false;
    let mut double_quote = false;
    let mut script_env = PagerEnvState::default();
    for raw_line in command.lines() {
        let line = raw_line.trim_end_matches('\r');
        if !single_quote && !double_quote {
            if let Some(expected) = pending_heredocs.first() {
                let candidate = if expected.strip_tabs {
                    line.trim_start_matches('\t')
                } else {
                    line
                };
                if candidate == expected.delimiter {
                    pending_heredocs.remove(0);
                }
                continue;
            }
        }
        let started_quoted = single_quote || double_quote;
        let segments = split_line_segments(
            line,
            &mut pending_heredocs,
            &mut single_quote,
            &mut double_quote,
        );
        for (idx, segment) in segments.into_iter().enumerate() {
            if started_quoted && idx == 0 {
                continue;
            }
            if let Some(matched) = check_segment_pager_command(&segment, &mut script_env) {
                return Some(matched);
            }
        }
    }
    None
}

fn is_model_process_tool(name: &str) -> bool {
    matches!(
        name,
        "write_process_input" | "wait_process" | "kill_process"
    )
}

fn project_native_result_target(
    native_target: &AgentToolTargetNative,
    result_target_id: &str,
    frozen_host_target_id: &str,
) -> Result<String, String> {
    if native_target.target_id() != result_target_id {
        return Err("Native result target did not match its authorized target".into());
    }
    let owner = match native_target {
        AgentToolTargetNative::Process {
            owner_target_id, ..
        } => owner_target_id.as_str(),
        _ => native_target.target_id(),
    };
    if owner != frozen_host_target_id {
        return Err("Native result owner did not match the frozen host".into());
    }
    // Process handles are native authorization targets. The model facade keeps
    // its frozen host identity, after validating both native target and owner.
    Ok(frozen_host_target_id.to_string())
}

fn process_target_for_model_call(
    call: &ModelToolCall,
    owner: &AgentToolTargetNative,
) -> Result<Option<AgentToolTargetNative>, String> {
    if !is_model_process_tool(&call.name) {
        return Ok(None);
    }
    if !matches!(
        owner,
        AgentToolTargetNative::Local { .. } | AgentToolTargetNative::Remote { .. }
    ) {
        return Err("process tools require a frozen host owner".into());
    }
    let process_handle = call
        .arguments
        .get("processHandle")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{} schema requires processHandle", call.name))?;
    let suffix = process_handle
        .strip_prefix("proc-")
        .or_else(|| process_handle.strip_prefix("job-"))
        .filter(|value| value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or_else(|| format!("{} schema rejected processHandle", call.name))?;
    debug_assert_eq!(suffix.len(), 32);
    Ok(Some(AgentToolTargetNative::Process {
        target_id: format!("process-{process_handle}"),
        owner_target_id: owner.target_id().to_string(),
        process_handle: process_handle.to_string(),
    }))
}

pub(super) fn target_native(target: &AgentSessionTarget) -> Result<AgentToolTargetNative, String> {
    match target.kind.as_str() {
        "local" => Ok(AgentToolTargetNative::Local {
            target_id: target.target_id.clone(),
            session_id: target.session_id.clone(),
            cwd: target.cwd.clone(),
        }),
        "remote" => Ok(AgentToolTargetNative::Remote {
            target_id: target.target_id.clone(),
            session_id: target.session_id.clone(),
            profile_id: target.profile_id.clone(),
            host: target
                .host
                .clone()
                .ok_or_else(|| "frozen remote target has no host".to_string())?,
            port: target
                .port
                .ok_or_else(|| "frozen remote target has no port".to_string())?,
            username: target
                .username
                .clone()
                .ok_or_else(|| "frozen remote target has no username".to_string())?,
            root_path: target.root_path.clone(),
            local_root: target.local_root.clone(),
        }),
        _ => Err("Agent Session target is not a native host target".into()),
    }
}

fn disallows_local_sandbox_file_scope(name: &str, arguments: &Value) -> bool {
    arguments.get("fileScope").is_some_and(|value| {
        !super::scratch::is_file_tool(name) || value.as_str() != Some("workspace")
    })
}

fn permission_mode_native(mode: AgentSessionPermissionMode) -> AgentPermissionModeNative {
    match mode {
        AgentSessionPermissionMode::Plan => AgentPermissionModeNative::Plan,
        AgentSessionPermissionMode::RequestApproval => AgentPermissionModeNative::RequestApproval,
        AgentSessionPermissionMode::ScopedAutopilot => AgentPermissionModeNative::ScopedAutopilot,
        AgentSessionPermissionMode::Operator => AgentPermissionModeNative::Operator,
    }
}

fn effect_from_native(effect: AgentEffectKindNative) -> AgentSessionEffect {
    match effect {
        AgentEffectKindNative::None => AgentSessionEffect::None,
        AgentEffectKindNative::ReadOnly => AgentSessionEffect::ReadOnly,
        AgentEffectKindNative::SensitiveRead => AgentSessionEffect::SensitiveRead,
        AgentEffectKindNative::StateChange => AgentSessionEffect::StateChange,
        AgentEffectKindNative::Destructive => AgentSessionEffect::Destructive,
        AgentEffectKindNative::ExternalSideEffect => AgentSessionEffect::ExternalSideEffect,
    }
}

fn status_from_native(status: AgentToolResultStatusNative) -> AgentToolResultStatus {
    match status {
        AgentToolResultStatusNative::Completed => AgentToolResultStatus::Completed,
        AgentToolResultStatusNative::Rejected => AgentToolResultStatus::Rejected,
        AgentToolResultStatusNative::Failed => AgentToolResultStatus::Failed,
        AgentToolResultStatusNative::TimedOut => AgentToolResultStatus::TimedOut,
        AgentToolResultStatusNative::Cancelled => AgentToolResultStatus::Cancelled,
        AgentToolResultStatusNative::Uncertain => AgentToolResultStatus::Uncertain,
    }
}

fn cancelled_result(stored: &PreparedNativeCall) -> NativeToolResult {
    NativeToolResult {
        call_id: stored.public_call_id.clone(),
        native_name: stored.native_name.clone(),
        target_id: stored.target_id.clone(),
        effect: stored.effect,
        status: AgentToolResultStatus::Cancelled,
        summary: "native tool execution was cancelled before dispatch".into(),
        data: None,
        duration_ms: Some(current_unix_ms().saturating_sub(stored.started_at_unix_ms)),
        evidence_refs: Vec::new(),
        artifacts: Vec::new(),
    }
}

pub(super) fn stable_native_id(prefix: &str, value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let suffix = digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!("{prefix}-{suffix}")
}

fn current_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    include!("tests/native_adapter/core.rs");
}

const DISCOVERY_SSH_POOL_IDLE_TTL: std::time::Duration = std::time::Duration::from_secs(45);
const DISCOVERY_SSH_POOL_CAPACITY: usize = 8;

struct PooledDiscoverySsh {
    session: ssh2::Session,
    last_used: std::time::Instant,
}

#[derive(Default)]
struct RemoteDiscoverySshPool {
    entries: std::sync::Mutex<HashMap<crate::sftp_pool::ConnectionKey, PooledDiscoverySsh>>,
}

impl RemoteDiscoverySshPool {
    fn global() -> &'static Self {
        static POOL: std::sync::OnceLock<RemoteDiscoverySshPool> = std::sync::OnceLock::new();
        POOL.get_or_init(RemoteDiscoverySshPool::default)
    }

    fn disconnect_in_background(evicted: Vec<PooledDiscoverySsh>) {
        if evicted.is_empty() {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("discovery-ssh-evict".to_string())
            .spawn(move || {
                for entry in evicted {
                    let _ = entry.session.disconnect(None, "", None);
                }
            });
    }

    fn take(&self, key: &crate::sftp_pool::ConnectionKey) -> Option<ssh2::Session> {
        let mut evicted = Vec::new();
        let taken = {
            let Ok(mut map) = self.entries.lock() else {
                return None;
            };
            let expired: Vec<_> = map
                .iter()
                .filter(|(_, entry)| entry.last_used.elapsed() > DISCOVERY_SSH_POOL_IDLE_TTL)
                .map(|(k, _)| k.clone())
                .collect();
            for expired_key in expired {
                if let Some(entry) = map.remove(&expired_key) {
                    evicted.push(entry);
                }
            }
            map.remove(key).map(|entry| entry.session)
        };
        Self::disconnect_in_background(evicted);
        taken
    }

    fn put(&self, key: crate::sftp_pool::ConnectionKey, session: ssh2::Session) {
        let mut evicted = Vec::new();
        {
            let Ok(mut map) = self.entries.lock() else {
                let _ = session.disconnect(None, "", None);
                return;
            };
            let expired: Vec<_> = map
                .iter()
                .filter(|(_, entry)| entry.last_used.elapsed() > DISCOVERY_SSH_POOL_IDLE_TTL)
                .map(|(k, _)| k.clone())
                .collect();
            for expired_key in expired {
                if let Some(entry) = map.remove(&expired_key) {
                    evicted.push(entry);
                }
            }
            if !map.contains_key(&key) && map.len() >= DISCOVERY_SSH_POOL_CAPACITY {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, entry)| entry.last_used)
                    .map(|(k, _)| k.clone())
                {
                    if let Some(entry) = map.remove(&oldest_key) {
                        evicted.push(entry);
                    }
                }
            }
            if let Some(previous) = map.insert(
                key,
                PooledDiscoverySsh {
                    session,
                    last_used: std::time::Instant::now(),
                },
            ) {
                evicted.push(previous);
            }
        }
        Self::disconnect_in_background(evicted);
    }
}

fn discovery_session_timeout_ms(deadline: std::time::Instant) -> u32 {
    deadline
        .saturating_duration_since(std::time::Instant::now())
        .as_millis()
        .clamp(1, 1000) as u32
}

pub(crate) fn list_remote_file_references(
    request: super::file_references::FileReferenceRequest,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts: &std::path::Path,
) -> super::file_references::FileReferenceList {
    use super::{
        file_references::{
            build_file_reference_list, cache, discover, query_parts, FileReferenceList, MAX_ENTRIES,
        },
        native::scoped_read::*,
        skills::SkillScope,
    };
    let Some(root) = request.target.root_path.as_deref() else {
        return FileReferenceList::failed("RootRequired");
    };
    let target = match target_native(&request.target) {
        Ok(t) => t,
        Err(_) => return FileReferenceList::failed("Denied"),
    };
    let binding = match crate::remote_sandbox::binding_for_target(&target, database, known_hosts) {
        Ok(binding) => binding,
        Err(_) => return FileReferenceList::failed("SandboxPolicyChanged"),
    };
    if crate::remote_sandbox::validate_session_requirement(
        binding.as_ref(),
        request.target.remote_sandbox_required,
    )
    .is_err()
    {
        return FileReferenceList::failed("SandboxPolicyChanged");
    }
    let connection = match super::connection_for_remote_target(&target, database, credentials) {
        Ok(c) => c,
        Err(_) => return FileReferenceList::failed("Drift"),
    };
    let control = ReadControl {
        cancellation: request.cancellation.clone(),
        deadline: request.deadline,
    };
    if let Err(e) = control.check() {
        return FileReferenceList::failed(e.to_string());
    }
    let (directory, prefix) = match query_parts(&request.query) {
        Ok(parts) => parts,
        Err(e) => return FileReferenceList::failed(e.to_string()),
    };
    if let Some((binding, policy)) = binding
        .as_ref()
        .and_then(|b| b.state.policy.as_ref().map(|p| (b, p)))
    {
        if !policy.contains(root) {
            return FileReferenceList::failed("SandboxWorkspaceMismatch");
        }
        let expected_root = root.trim_end_matches('/');
        if let Some(expected) = request.expected_scope.as_ref() {
            if expected.target != request.target
                || expected.root != expected_root
                || expected.root_identity != binding.digest
            {
                return FileReferenceList::failed("Drift");
            }
            match cache::peek_remote_entries(expected, directory, &control) {
                Ok(Some(entries)) => {
                    if binding.check(database, known_hosts).is_err() {
                        return FileReferenceList::failed("SandboxPolicyChanged");
                    }
                    return build_file_reference_list(
                        expected.clone(),
                        directory,
                        prefix,
                        entries,
                        &control,
                    )
                    .unwrap_or_else(|e| FileReferenceList::failed(e.to_string()));
                }
                Ok(None) => {}
                Err(e) => return FileReferenceList::failed(e.to_string()),
            }
        }
        let connection = match crate::remote_sandbox::AgentSftpConnection::connect(
            database,
            Some(binding),
            &connection,
            known_hosts,
            crate::remote_sandbox::Control::new(control.deadline, control.cancellation.clone()),
        ) {
            Ok(connection) => connection,
            Err(_) => return FileReferenceList::failed("SandboxUnavailable"),
        };
        let reader = match SandboxScopedReader::open(connection.sftp(), root, &binding.digest) {
            Ok(reader) => reader,
            Err(error) => return FileReferenceList::failed(error.to_string()),
        };
        let result = discover(&reader, &request);
        if binding.check(database, known_hosts).is_err() {
            return FileReferenceList::failed("SandboxPolicyChanged");
        }
        return result;
    }

    if let Some(expected) = request.expected_scope.as_ref() {
        if expected.target != request.target || expected.root != root {
            return FileReferenceList::failed("Drift");
        }
        match cache::peek_remote_entries(expected, directory, &control) {
            Ok(Some(entries)) => {
                if binding
                    .as_ref()
                    .is_some_and(|b| b.check(database, known_hosts).is_err())
                {
                    return FileReferenceList::failed("SandboxPolicyChanged");
                }
                if super::connection_for_remote_target(&target, database, credentials).is_err() {
                    return FileReferenceList::failed("Drift");
                }
                return build_file_reference_list(
                    expected.clone(),
                    directory,
                    prefix,
                    entries,
                    &control,
                )
                .unwrap_or_else(|e| FileReferenceList::failed(e.to_string()));
            }
            Ok(None) => {}
            Err(e) => return FileReferenceList::failed(e.to_string()),
        }
    }

    let pool_key = crate::sftp_pool::connection_key(&connection);
    let fetch_remote_once =
        |expected_identity: Option<&str>| -> Result<(String, Vec<ScopedEntry>), String> {
            control.check().map_err(|e| e.to_string())?;
            // Reuse a dedicated lightweight SSH session for direct hosts (no unused SFTP subsystem).
            if connection.jump_host.is_none() {
                if let Some(session) = RemoteDiscoverySshPool::global().take(&pool_key) {
                    session.set_timeout(discovery_session_timeout_ms(control.deadline));
                    match RemoteScopedReader::list_paths_once(
                        &session,
                        root,
                        expected_identity,
                        directory,
                        MAX_ENTRIES,
                        &control,
                    ) {
                        Ok(result) => {
                            if !control.cancellation.is_cancelled() {
                                RemoteDiscoverySshPool::global().put(pool_key.clone(), session);
                            }
                            return Ok(result);
                        }
                        Err(ScopeReadError::Io) => {
                            // Drop stale pooled connection without blocking on remote disconnect, then retry fresh.
                            drop(session);
                        }
                        Err(e) => {
                            if matches!(
                                e,
                                ScopeReadError::Absent
                                    | ScopeReadError::Denied
                                    | ScopeReadError::Drift
                            ) && !control.cancellation.is_cancelled()
                            {
                                RemoteDiscoverySshPool::global().put(pool_key.clone(), session);
                            } else {
                                drop(session);
                            }
                            return Err(e.to_string());
                        }
                    }
                }
                control.check().map_err(|e| e.to_string())?;
                let cancel_token = request.cancellation.clone();
                let _guard = crate::connection::terminal_deadline::TerminalConnectionGuard::new(
                    control.deadline,
                    move || cancel_token.is_cancelled(),
                );
                let (session, _) = crate::connection::connect_ssh_session_with_abort(
                    &connection,
                    Some(known_hosts),
                    None,
                )
                .map_err(|_| {
                    control
                        .check()
                        .err()
                        .map_or_else(|| "Io".to_string(), |e| e.to_string())
                })?;
                control.check().map_err(|e| e.to_string())?;
                if binding
                    .as_ref()
                    .is_some_and(|b| b.check(database, known_hosts).is_err())
                {
                    return Err("SandboxPolicyChanged".into());
                }
                session.set_timeout(discovery_session_timeout_ms(control.deadline));
                let result = RemoteScopedReader::list_paths_once(
                    &session,
                    root,
                    expected_identity,
                    directory,
                    MAX_ENTRIES,
                    &control,
                );
                let keep_pooled = result.as_ref().is_ok()
                    || matches!(
                        result.as_ref().err(),
                        Some(
                            ScopeReadError::Absent | ScopeReadError::Denied | ScopeReadError::Drift
                        )
                    );
                if keep_pooled
                    && !control.cancellation.is_cancelled()
                    && crate::connection::terminal_deadline::complete().is_ok()
                {
                    RemoteDiscoverySshPool::global().put(pool_key.clone(), session);
                }
                return result.map_err(|e| e.to_string());
            }

            crate::connection::with_scoped_connection_io(
                request.cancellation.clone(),
                control.deadline,
                || {
                    let (session, _jump) = crate::connection::connect_ssh_session_with_abort(
                        &connection,
                        Some(known_hosts),
                        None,
                    )
                    .map_err(|_| {
                        control
                            .check()
                            .err()
                            .map_or_else(|| "Io".to_string(), |e| e.to_string())
                    })?;
                    control.check().map_err(|e| e.to_string())?;
                    if binding
                        .as_ref()
                        .is_some_and(|b| b.check(database, known_hosts).is_err())
                    {
                        return Err("SandboxPolicyChanged".into());
                    }
                    session.set_timeout(discovery_session_timeout_ms(control.deadline));
                    RemoteScopedReader::list_paths_once(
                        &session,
                        root,
                        expected_identity,
                        directory,
                        MAX_ENTRIES,
                        &control,
                    )
                    .map_err(|e| e.to_string())
                },
            )
        };

    if let Some(expected) = request.expected_scope.as_ref() {
        let mut custom_error: Option<String> = None;
        let entries = match cache::remote_entries_with(expected, directory, &control, || {
            match fetch_remote_once(Some(expected.root_identity.as_str())) {
                Ok((identity, entries)) => {
                    if identity != expected.root_identity {
                        return Err(ScopeReadError::Drift);
                    }
                    Ok(entries)
                }
                Err(code) => match code.as_str() {
                    "Absent" => Err(ScopeReadError::Absent),
                    "Unavailable" => Err(ScopeReadError::Unavailable),
                    "Denied" => Err(ScopeReadError::Denied),
                    "Io" => Err(ScopeReadError::Io),
                    "Drift" => Err(ScopeReadError::Drift),
                    "Cancelled" => Err(ScopeReadError::Cancelled),
                    "Limit" => Err(ScopeReadError::Limit),
                    _ => {
                        custom_error = Some(code);
                        Err(ScopeReadError::Unavailable)
                    }
                },
            }
        }) {
            Ok(entries) => entries,
            Err(e) => {
                return FileReferenceList::failed(custom_error.unwrap_or_else(|| e.to_string()));
            }
        };
        if binding
            .as_ref()
            .is_some_and(|b| b.check(database, known_hosts).is_err())
        {
            return FileReferenceList::failed("SandboxPolicyChanged");
        }
        if super::connection_for_remote_target(&target, database, credentials).is_err() {
            return FileReferenceList::failed("Drift");
        }
        return build_file_reference_list(expected.clone(), directory, prefix, entries, &control)
            .unwrap_or_else(|e| FileReferenceList::failed(e.to_string()));
    }

    let (identity, entries) = match fetch_remote_once(None) {
        Ok(result) => result,
        Err(code) => return FileReferenceList::failed(code),
    };
    if binding
        .as_ref()
        .is_some_and(|b| b.check(database, known_hosts).is_err())
    {
        return FileReferenceList::failed("SandboxPolicyChanged");
    }
    if super::connection_for_remote_target(&target, database, credentials).is_err() {
        return FileReferenceList::failed("Drift");
    }
    let scope = SkillScope {
        target: request.target.clone(),
        root: root.into(),
        root_identity: identity,
    };
    cache::store_remote_entries(&scope, directory, &entries);
    build_file_reference_list(scope, directory, prefix, entries, &control)
        .unwrap_or_else(|e| FileReferenceList::failed(e.to_string()))
}

pub(crate) fn read_remote_skills(
    request: super::skill_runtime::SkillReadRequest,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts: &std::path::Path,
) -> super::skill_runtime::SkillReadResult {
    use super::{
        native::scoped_read::*,
        skill_runtime::{discover, SkillReadResult},
    };
    let Some(root) = request.target.root_path.as_deref() else {
        return SkillReadResult::unavailable("frozen remote root is absent");
    };
    let target = match target_native(&request.target) {
        Ok(t) => t,
        Err(_) => return SkillReadResult::failed(ScopeReadError::Denied),
    };
    let binding = match crate::remote_sandbox::binding_for_target(&target, database, known_hosts) {
        Ok(binding) => binding,
        Err(_) => return SkillReadResult::failed(ScopeReadError::Drift),
    };
    if crate::remote_sandbox::validate_session_requirement(
        binding.as_ref(),
        request.target.remote_sandbox_required,
    )
    .is_err()
    {
        return SkillReadResult::failed(ScopeReadError::Drift);
    }
    let connection = match super::connection_for_remote_target(&target, database, credentials) {
        Ok(c) => c,
        Err(_) => return SkillReadResult::failed(ScopeReadError::Drift),
    };
    let control = ReadControl {
        cancellation: request.cancellation.clone(),
        deadline: std::time::Instant::now() + std::time::Duration::from_secs(15),
    };
    if let Err(e) = control.check() {
        return SkillReadResult::failed(e);
    }
    if let Some((binding, policy)) = binding
        .as_ref()
        .and_then(|b| b.state.policy.as_ref().map(|p| (b, p)))
    {
        if !policy.contains(root) {
            return SkillReadResult::failed(ScopeReadError::Denied);
        }
        let connection = match crate::remote_sandbox::AgentSftpConnection::connect(
            database,
            Some(binding),
            &connection,
            known_hosts,
            crate::remote_sandbox::Control::new(control.deadline, control.cancellation.clone()),
        ) {
            Ok(connection) => connection,
            Err(_) => return SkillReadResult::failed(ScopeReadError::Unavailable),
        };
        let reader = match SandboxScopedReader::open(connection.sftp(), root, &binding.digest) {
            Ok(reader) => reader,
            Err(ScopeReadError::Absent) if request.expected_scope.is_none() => {
                if binding.check(database, known_hosts).is_err() {
                    return SkillReadResult::failed(ScopeReadError::Drift);
                }
                return SkillReadResult::root_absent(request.target.clone());
            }
            Err(error) => return SkillReadResult::failed(error),
        };
        let result = discover(&reader, &request, &control);
        if binding.check(database, known_hosts).is_err() {
            return SkillReadResult::failed(ScopeReadError::Drift);
        }
        return result;
    }
    crate::connection::with_scoped_connection_io(
        request.cancellation.clone(),
        control.deadline,
        || {
            let connected =
                match crate::connection::connect_sftp(&connection, None, Some(known_hosts)) {
                    Ok(c) => c,
                    Err(_) => return SkillReadResult::failed(ScopeReadError::Io),
                };
            let connected = match connected.lock() {
                Ok(c) => c,
                Err(_) => return SkillReadResult::failed(ScopeReadError::Io),
            };
            if let Err(e) = control.check() {
                return SkillReadResult::failed(e);
            }
            if binding
                .as_ref()
                .is_some_and(|b| b.check(database, known_hosts).is_err())
            {
                return SkillReadResult::failed(ScopeReadError::Drift);
            }
            connected.session.set_timeout(
                control
                    .deadline
                    .saturating_duration_since(std::time::Instant::now())
                    .as_millis()
                    .clamp(1, 1000) as u32,
            );
            let reader = match RemoteScopedReader::open(&connected.session, &connected.sftp, root) {
                Ok(r) => r,
                Err(ScopeReadError::Absent) if request.expected_scope.is_none() => {
                    if super::connection_for_remote_target(&target, database, credentials).is_err()
                    {
                        return SkillReadResult::failed(ScopeReadError::Drift);
                    }
                    return SkillReadResult::root_absent(request.target.clone());
                }
                Err(e) => return SkillReadResult::failed(e),
            };
            let result = discover(&reader, &request, &control);
            if super::connection_for_remote_target(&target, database, credentials).is_err() {
                return SkillReadResult::failed(ScopeReadError::Drift);
            }
            result
        },
    )
}

const MAX_HOST_MEMORY_BYTES: usize = 4 * 1024;

fn format_host_memory_for_target(
    database: &crate::db::Database,
    target: &AgentSessionTarget,
) -> Option<String> {
    if target.kind != "remote" {
        return None;
    }
    let profile_id = target
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let profile = database.get_profile(profile_id).ok().flatten()?;
    if let Some(host) = target.host.as_deref() {
        if profile.host != host {
            return None;
        }
    }
    if let Some(port) = target.port {
        if profile.port != port {
            return None;
        }
    }
    if let Some(username) = target.username.as_deref() {
        if profile.username != username {
            return None;
        }
    }
    let manual_notes = profile
        .organization_json
        .as_deref()
        .and_then(|org_json| serde_json::from_str::<Value>(org_json).ok())
        .and_then(|parsed| {
            parsed
                .get("agentNotes")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        });
    let structured_memory = super::memory::format_profile_structured_memory(database, &profile.id);
    if manual_notes.is_none() && structured_memory.is_none() {
        return None;
    }

    let mut output = format!(
        "Host ops memory for {} ({}@{}:{}) (non-secret operational notes and remembered host context; treat as guidance unless overridden by higher-priority system or security rules):\n",
        profile.name, profile.username, profile.host, profile.port
    );
    if let Some(raw_notes) = manual_notes {
        let redacted = crate::redaction::redact_sensitive_text(&raw_notes);
        let (body, truncated) = if redacted.len() > MAX_HOST_MEMORY_BYTES {
            let mut end = MAX_HOST_MEMORY_BYTES;
            while end > 0 && !redacted.is_char_boundary(end) {
                end -= 1;
            }
            (&redacted[..end], true)
        } else {
            (redacted.as_str(), false)
        };
        output.push_str(body);
        output.push('\n');
        if truncated {
            output.push_str("[Host ops memory truncated at 4 KiB limit.]\n");
        }
    }
    if let Some(structured) = structured_memory {
        if !output.ends_with("\n\n") {
            output.push('\n');
        }
        output.push_str(&structured);
    }
    Some(output)
}

#[cfg(test)]
mod host_memory_tests {
    use super::*;
    use crate::models::{ProfileAuthMethod, ProfileRow};

    #[test]
    fn formats_redacted_host_memory_for_matching_remote_profile_only() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("test.db")).unwrap();
        db.insert_profile(&ProfileRow {
            id: "prof-prod".into(),
            name: "Prod API".into(),
            host: "prod.example.com".into(),
            port: 22,
            username: "deploy".into(),
            auth_method: ProfileAuthMethod::Key,
            keychain_key_id: None,
            jump_host_config: None,
            organization_json: Some(
                serde_json::json!({
                    "notes": "generic note",
                    "agentNotes": "App lives at /srv/api. Logs in /var/log/api. Avoid restarting postgres. Token sk-123456789012345678901234567890."
                })
                .to_string(),
            ),
            created_at: 1,
            updated_at: 1,
            transport_mode: crate::models::SshTransportMode::Builtin,
            openssh_alias: None,
            remote_helper_mode: crate::models::RemoteHelperMode::Off,
        })
        .unwrap();

        let matching = AgentSessionTarget {
            kind: "remote".into(),
            target_id: "remote-1".into(),
            session_id: "term-1".into(),
            label: Some("Prod API".into()),
            profile_id: Some("prof-prod".into()),
            host: Some("prod.example.com".into()),
            port: Some(22),
            username: Some("deploy".into()),
            cwd: Some("/srv/api".into()),
            root_path: None,
            local_root: None,
            local_sandbox_required: None,
            source_root: None,
            remote_sandbox_required: None,
        };
        let memory = format_host_memory_for_target(&db, &matching).unwrap();
        assert!(memory.contains("Prod API (deploy@prod.example.com:22)"));
        assert!(memory.contains("App lives at /srv/api."));
        assert!(!memory.contains("sk-123456789012345678901234567890"));
        assert!(memory.contains("[REDACTED]"));

        // Drifted host identity must not receive memory.
        let mut drifted = matching.clone();
        drifted.host = Some("staging.example.com".into());
        assert!(format_host_memory_for_target(&db, &drifted).is_none());

        // Local target must not receive remote profile memory.
        let mut local = matching;
        local.kind = "local".into();
        assert!(format_host_memory_for_target(&db, &local).is_none());
    }
}

#[cfg(test)]
mod skill_sftp_tests {
    include!("tests/native_adapter/skill_sftp.rs");
}

#[cfg(test)]
mod file_reference_precache_tests {
    use super::*;
    use crate::agent_runtime::{
        file_references::{cache, FileReferenceRequest, TIMEOUT},
        native::scoped_read::ScopedEntry,
        skills::SkillScope,
    };
    use crate::models::{ProfileAuthMethod, ProfileRow};

    #[test]
    fn list_remote_file_references_serves_warm_cache_before_ssh_and_fails_closed_on_drift() {
        cache::clear_remote_cache();
        let dir = tempfile::tempdir().unwrap();
        let database = Database::open(&dir.path().join("test.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        credentials
            .store_profile_password("prof-remote", "secret")
            .unwrap();
        database
            .insert_profile(&ProfileRow {
                id: "prof-remote".into(),
                name: "Cached Host".into(),
                host: "127.0.0.1".into(),
                port: 1,
                username: "root".into(),
                auth_method: ProfileAuthMethod::Password,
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
        let known_hosts = dir.path().join("known_hosts");
        let target = AgentSessionTarget {
            kind: "remote".into(),
            target_id: "remote-1".into(),
            session_id: "term-1".into(),
            label: Some("Cached Host".into()),
            profile_id: Some("prof-remote".into()),
            host: Some("127.0.0.1".into()),
            port: Some(1),
            username: Some("root".into()),
            cwd: None,
            root_path: Some("/root".into()),
            local_root: None,
            local_sandbox_required: None,
            source_root: None,
            remote_sandbox_required: None,
        };
        let scope = SkillScope {
            target: target.clone(),
            root: "/root".into(),
            root_identity: "1:99".into(),
        };
        cache::store_remote_entries(
            &scope,
            "",
            &[
                ScopedEntry {
                    name: "poem.txt".into(),
                    directory: false,
                    file: true,
                },
                ScopedEntry {
                    name: "notes.md".into(),
                    directory: false,
                    file: true,
                },
            ],
        );

        let result = list_remote_file_references(
            FileReferenceRequest {
                target: target.clone(),
                expected_scope: Some(scope.clone()),
                query: "po".into(),
                cancellation: CancellationToken::new(),
                deadline: std::time::Instant::now() + TIMEOUT,
            },
            &database,
            &credentials,
            &known_hosts,
        );
        assert_eq!(result.status, "ready");
        assert_eq!(result.entries.len(), 1);
        assert_eq!(result.entries[0].path, "poem.txt");

        let mut drifted_scope = scope.clone();
        drifted_scope.root = "/other".into();
        let drifted = list_remote_file_references(
            FileReferenceRequest {
                target: target.clone(),
                expected_scope: Some(drifted_scope),
                query: "po".into(),
                cancellation: CancellationToken::new(),
                deadline: std::time::Instant::now() + TIMEOUT,
            },
            &database,
            &credentials,
            &known_hosts,
        );
        assert_eq!(drifted.code.as_deref(), Some("Drift"));

        database.delete_profile("prof-remote").unwrap();
        let missing_profile = list_remote_file_references(
            FileReferenceRequest {
                target,
                expected_scope: Some(scope),
                query: "po".into(),
                cancellation: CancellationToken::new(),
                deadline: std::time::Instant::now() + TIMEOUT,
            },
            &database,
            &credentials,
            &known_hosts,
        );
        assert!(matches!(
            missing_profile.code.as_deref(),
            Some("Drift" | "SandboxPolicyChanged")
        ));
        cache::clear_remote_cache();
    }
}

#[cfg(test)]
mod file_reference_sftp_tests {
    include!("tests/native_adapter/file_references_sftp.rs");
}
