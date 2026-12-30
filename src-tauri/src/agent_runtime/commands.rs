use std::sync::Arc;

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::keychain::CredentialManager;

use super::{
    AgentArtifactRequest, AgentArtifactResponse, AgentChildInputRequest, AgentChildInspection,
    AgentChildRequest, AgentCommittedEventsRequest, AgentFleetControlRequest, AgentFleetInspection,
    AgentFleetPlanRequest, AgentFleetReconcileRequest, AgentInboxMutationInput,
    AgentRecoveryCheckpoint, AgentRecoveryReconcileInput, AgentRecoverySessionInput, AgentRuntime,
    AgentSessionEventPage, AgentSessionEventsRequest, AgentSessionListPage,
    AgentSessionListRequest, AgentSessionRenameInput, AgentSessionSnapshot,
    AgentSubagentSpawnRequest, AgentToolDecisionInput, CreateAgentSessionRequest,
};

pub(crate) const AGENT_RUNTIME_SESSION_EVENT: &str = "agent-runtime-session-event";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentTerminalLeaseControlInput {
    session_id: String,
    agent_session_id: String,
    operation_id: String,
    #[serde(default)]
    terminal_connected: bool,
    #[serde(default)]
    output_listener_ready: bool,
    #[serde(default)]
    has_pending_user_input: bool,
    #[serde(default)]
    has_unverified_user_submission: bool,
    #[serde(default)]
    has_credential_prompt: bool,
    #[serde(default)]
    reduced_motion: Option<bool>,
}

#[tauri::command]
pub(crate) fn agent_runtime_terminal_owner(
    runtime: State<'_, AgentRuntime>,
    session_id: String,
) -> Result<Option<String>, String> {
    super::session::validate_identifier(&session_id, "terminal session id")?;
    runtime.terminal_turn_owner(&session_id)
}

#[tauri::command]
pub(crate) async fn agent_runtime_terminal_manual_handoffs(
    runtime: State<'_, AgentRuntime>,
    terminals: State<'_, crate::models::SessionManager>,
) -> Result<Vec<super::user_questions::LiveTerminalManualHandoff>, String> {
    runtime.terminal_manual_handoffs(&terminals)
}

#[tauri::command]
pub(crate) fn agent_runtime_terminal_lease_ready(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentTerminalLeaseControlInput,
) -> Result<bool, String> {
    configure_runtime(&app, &runtime)?;
    runtime.acknowledge_terminal_lease_ready(
        &input.session_id,
        &input.agent_session_id,
        &input.operation_id,
        input.terminal_connected,
        input.output_listener_ready,
        input.has_pending_user_input,
        input.has_unverified_user_submission,
        input.has_credential_prompt,
        input.reduced_motion.unwrap_or(true),
    )
}

#[tauri::command]
pub(crate) async fn agent_runtime_takeover_terminal(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    sessions: State<'_, crate::models::SessionManager>,
    input: AgentTerminalLeaseControlInput,
) -> Result<bool, String> {
    // Keep takeover off Tauri's synchronous IPC path: releasing the lease
    // publishes an event back to the same webview, which must remain free to
    // receive it and update the terminal UI.
    configure_runtime(&app, &runtime)?;
    let result = runtime.takeover_terminal(
        &sessions,
        &input.session_id,
        &input.agent_session_id,
        &input.operation_id,
    );
    if let Err(ref error) = result {
        if error.starts_with("TERMINAL_INPUT_RECOVERY_REQUIRED") {
            crate::commands::emit_terminal_integration_state(&app, &input.session_id);
        }
    }
    result
}

#[tauri::command]
pub(crate) async fn agent_runtime_handoff_uncertain_foreground(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentTerminalLeaseControlInput,
) -> Result<bool, String> {
    configure_runtime(&app, &runtime)?;
    let handed_off = runtime.handoff_uncertain_foreground(
        &input.session_id,
        &input.agent_session_id,
        &input.operation_id,
    )?;
    if handed_off {
        crate::commands::emit_terminal_integration_state(&app, &input.session_id);
    }
    Ok(handed_off)
}

#[tauri::command]
pub(crate) async fn agent_runtime_prepare_images(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    images: Vec<super::images::ImageUpload>,
) -> Result<Vec<super::images::ImageUpload>, String> {
    configure_runtime(&app, &runtime)?;
    runtime.prepare_images(images).await
}

#[tauri::command]
pub(crate) async fn agent_runtime_submit_images(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: super::images::ImageSubmission,
    paused: Option<bool>,
    target_turn_id: Option<String>,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    let session_id = input.session_id.clone();
    let submission_id = input.client_operation_id.clone();
    let snapshot = runtime
        .submit_images_with_admission(input, paused.unwrap_or(false), target_turn_id.as_deref())
        .await?;
    runtime.generate_session_title(&session_id, submission_id);
    Ok(snapshot)
}
#[tauri::command]
pub(crate) fn agent_runtime_cancel_image_submission(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: super::images::ImageOperation,
) -> Result<bool, String> {
    configure_runtime(&app, &runtime)?;
    runtime.cancel_image_submission(input)
}
#[tauri::command]
pub(crate) async fn agent_runtime_image_preview(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: super::images::ImagePreviewRequest,
) -> Result<String, String> {
    configure_runtime(&app, &runtime)?;
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.image_preview(input))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn configure_runtime(app: &AppHandle, runtime: &AgentRuntime) -> Result<(), String> {
    if runtime.is_app_configured() {
        return Ok(());
    }
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("failed to resolve ShellSpan home directory: {error}"))?;
    runtime.configure(crate::shellspan_data_dir(&home))?;
    runtime.attach_petdex(app.state::<crate::petdex::PetdexAdapter>().inner().clone())?;
    runtime.configure_llm(
        app.state::<crate::llm::runtime::LlmRuntime>()
            .inner()
            .clone(),
    )?;
    runtime.configure_native(app.clone())?;
    runtime.configure_app_inspector(Arc::new(
        super::app_actions::TauriAppWorkspaceInspector::new(app.clone()),
    ))?;
    runtime.configure_app_session_coordinator(Arc::new(
        super::app_actions::TauriAppSessionCoordinator::new(app.clone()),
    ))?;
    runtime.configure_memory_database(app.state::<crate::db::Database>().inner().clone())?;
    let emitter = app.clone();
    runtime.set_event_publisher(Arc::new(move |event| {
        if let Err(error) = emitter.emit(AGENT_RUNTIME_SESSION_EVENT, event) {
            log::warn!("Failed to publish committed Agent Session event: {error}");
        }
    }))?;
    runtime.mark_app_configured();
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentSessionInput {
    session_id: String,
    message_id: String,
    #[serde(default)]
    client_submission_id: Option<String>,
    content: String,
    #[serde(default)]
    terminal_context: Option<super::AgentTerminalContextSnapshot>,
    #[serde(default)]
    paused: bool,
    #[serde(default)]
    target_turn_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentRuntimeStartInput {
    session_id: String,
    selection: crate::llm::routes::ModelSelection,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentModelRetryInput {
    session_id: String,
    turn_id: String,
}

#[tauri::command]
pub(crate) async fn agent_runtime_retry_model(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, CredentialManager>,
    input: AgentModelRetryInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.configure_credentials(credentials.inner().clone())?;
    let snapshot = runtime.session(&input.session_id)?;
    if snapshot.header.subagent.is_some() {
        return runtime
            .retry_child_failure(super::AgentChildRetryRequest {
                parent_session_id: snapshot
                    .header
                    .parent_session_id
                    .ok_or("CHILD_RETRY_UNAVAILABLE: child has no parent")?,
                child_session_id: input.session_id,
                turn_id: input.turn_id,
                content: None,
            })
            .await;
    }
    let selection = runtime
        .session(&input.session_id)?
        .header
        .model_selection
        .ok_or("MODEL_RETRY_UNAVAILABLE: select a model first")?;
    let (provider, api_key) = {
        let llm = app.state::<crate::llm::runtime::LlmRuntime>();
        let routes = llm.routes.snapshot()?;
        let route = routes.route(&selection.route_id)?;
        let selection = crate::llm::routes::ModelSelection {
            route_id: selection.route_id.clone(),
            model_id: selection.model_id,
            reasoning_effort: selection.reasoning_effort,
        };
        (route.provider(&selection)?, llm.routes.credential(route)?)
    };
    runtime
        .retry_model_failure(&input.session_id, &input.turn_id, provider, api_key)
        .await
}

#[tauri::command]
pub(crate) fn agent_runtime_wake_retry(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionIdInput,
) -> Result<bool, String> {
    configure_runtime(&app, &runtime)?;
    runtime.wake_retry(&input.session_id)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentRuntimeModelSelectionInput {
    session_id: String,
    selection: crate::llm::routes::ModelSelection,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentRuntimeInjectionInput {
    session_id: String,
    message_id: String,
    label: String,
    content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentSessionIdInput {
    session_id: String,
}

const LOCAL_SANDBOX_ALLOWED_TOOLS: &[&str] = &[
    "run_terminal_command",
    "ask_user_question",
    "read_tool_result",
    "read_file",
    "list_directory",
    "search_text",
    "write_file",
    "edit_file",
    "apply_patch",
    "trash_file",
    "skill",
    "propose_skill",
    "update_plan",
];

pub(super) fn rollback_created_local_sandbox(
    app: &AppHandle,
    created: Option<(super::LocalSandboxKind, String)>,
) {
    let Some((kind, workspace)) = created else {
        return;
    };
    let Ok(home) = app.path().home_dir() else {
        return;
    };
    match kind {
        #[cfg(windows)]
        super::LocalSandboxKind::WindowsAppContainer => {
            let data = crate::shellspan_data_dir(&home);
            if let Err(error) = super::native::windows_sandbox::remove_workspace(
                &data,
                std::path::Path::new(&workspace),
            ) {
                log::warn!(
                    "Failed to roll back Windows sandbox workspace: {}",
                    crate::redaction::redact_sensitive_text(&error)
                );
            }
        }
        #[cfg(target_os = "macos")]
        super::LocalSandboxKind::MacNono => {
            let data = crate::shellspan_data_dir(&home);
            if let Err(error) = super::native::mac_sandbox::remove_workspace(
                &data,
                std::path::Path::new(&workspace),
            ) {
                log::warn!(
                    "Failed to roll back macOS sandbox workspace: {}",
                    crate::redaction::redact_sensitive_text(&error)
                );
            }
        }
        #[allow(unreachable_patterns)]
        _ => {
            let _ = workspace;
        }
    }
}

#[tauri::command]
pub(crate) fn agent_runtime_create_session(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    mut request: CreateAgentSessionRequest,
    bypass_local_sandbox: Option<bool>,
) -> Result<AgentSessionSnapshot, String> {
    if request.parent_session_id.is_some() || request.subagent.is_some() {
        return Err("Create child Agent Sessions through the delegation command".into());
    }
    configure_runtime(&app, &runtime)?;
    let created_sandbox =
        apply_connection_sandbox(&app, &mut request, bypass_local_sandbox.unwrap_or(false))?;
    let result = runtime.create_session(request);
    if result.is_err() {
        rollback_created_local_sandbox(&app, created_sandbox);
    }
    result
}

#[tauri::command]
pub(crate) fn agent_runtime_continue_on_target(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    mut request: CreateAgentSessionRequest,
    bypass_local_sandbox: Option<bool>,
) -> Result<AgentSessionSnapshot, String> {
    if request.parent_session_id.is_some() || request.subagent.is_some() {
        return Err("Create child Agent Sessions through the delegation command".into());
    }
    configure_runtime(&app, &runtime)?;
    let created_sandbox =
        apply_connection_sandbox(&app, &mut request, bypass_local_sandbox.unwrap_or(false))?;
    let result = runtime.continue_on_target(request);
    if result.is_err() {
        rollback_created_local_sandbox(&app, created_sandbox);
    }
    result
}

pub(super) fn is_workbench_ask_only_target(target: &super::AgentSessionTarget) -> bool {
    target.target_id == super::prompt::WORKBENCH_ASK_TARGET_ID
        && target.session_id == super::prompt::WORKBENCH_ASK_TARGET_ID
        && target
            .local_root
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        && target
            .cwd
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        && target
            .root_path
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
}

pub(super) fn is_workbench_ask_only_request(request: &CreateAgentSessionRequest) -> bool {
    let Some(target) = request.target.as_ref() else {
        return false;
    };
    if !is_workbench_ask_only_target(target) {
        return false;
    }
    request.capability_scope.as_ref().is_some_and(|scope| {
        scope.tool_names.iter().all(|name| {
            super::user_questions::is_question_tool(name)
                || super::app_actions::is_app_control_tool(name)
                || matches!(
                    name.as_str(),
                    super::tool_output::READ_TOOL_RESULT | "update_plan"
                )
        }) && scope
            .effects
            .iter()
            .all(|effect| *effect == super::AgentSessionEffect::None)
    })
}

pub(super) fn validate_workbench_local_root(
    candidate: &str,
    home: &std::path::Path,
    data_dir: &std::path::Path,
) -> Result<String, String> {
    let trimmed = candidate.trim();
    if trimmed.is_empty() {
        return Err("WORKBENCH_WORKSPACE_INVALID: local workspace path is empty".into());
    }
    let path = std::path::Path::new(trimmed);
    let canonical = super::native::sandbox_sync::is_importable_project_root(path, home, data_dir)
        .ok_or_else(|| {
            "WORKBENCH_WORKSPACE_INVALID: choose an existing project directory (cannot mount filesystem root, home directory, symlinks, or ShellSpan's data directory)".to_string()
        })?;
    canonical
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| "WORKBENCH_WORKSPACE_INVALID: workspace path must be valid UTF-8".into())
}

fn validate_workbench_target_identity(target: &super::AgentSessionTarget) -> Result<bool, String> {
    let is_wb_target = target.target_id == super::prompt::WORKBENCH_ASK_TARGET_ID;
    let is_wb_session = target.session_id == super::prompt::WORKBENCH_ASK_TARGET_ID;
    if !is_wb_target && !is_wb_session {
        return Ok(false);
    }
    if is_wb_target != is_wb_session {
        return Err(
            "WORKBENCH_WORKSPACE_INVALID: workbench target_id and session_id must match".into(),
        );
    }
    Ok(true)
}

fn prepare_workbench_workspace_target(
    app: &AppHandle,
    request: &mut CreateAgentSessionRequest,
) -> Result<(), String> {
    let ask_only = is_workbench_ask_only_request(request);
    let Some(target) = request.target.as_mut() else {
        return Ok(());
    };
    if !validate_workbench_target_identity(target)? {
        return Ok(());
    }
    if target.kind != "local" {
        return Err(
            "WORKBENCH_WORKSPACE_INVALID: workbench workspace sessions require a local target"
                .into(),
        );
    }
    if request.execution_surface != super::AgentExecutionSurface::Direct {
        return Err(
            "WORKBENCH_WORKSPACE_DIRECT_REQUIRED: workbench workspace sessions use Direct execution"
                .into(),
        );
    }
    if ask_only || is_workbench_ask_only_target(target) {
        return Ok(());
    }
    let raw_root = target
        .local_root
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            target
                .cwd
                .as_deref()
                .filter(|value| !value.trim().is_empty())
        })
        .ok_or("WORKBENCH_WORKSPACE_INVALID: local workspace path is empty")?;
    let home = app.path().home_dir().map_err(|error| {
        format!("WORKBENCH_WORKSPACE_INVALID: failed to resolve home directory: {error}")
    })?;
    let data_dir = crate::shellspan_data_dir(&home);
    let canonical = validate_workbench_local_root(raw_root, &home, &data_dir)?;
    target.cwd = Some(canonical.clone());
    target.local_root = Some(canonical);
    Ok(())
}

fn validate_direct_remote_target_request(
    request: &CreateAgentSessionRequest,
) -> Result<(), String> {
    let Some(target) = request.target.as_ref() else {
        return Ok(());
    };
    let is_direct_remote = target.session_id.starts_with("direct-")
        || target.target_id.starts_with("project-remote-")
        || target.target_id.starts_with("profile-");
    if !is_direct_remote {
        return Ok(());
    }
    if target.kind != "remote" {
        return Err(
            "DIRECT_REMOTE_TARGET_INVALID: direct remote sessions require a remote target".into(),
        );
    }
    if request.execution_surface != super::AgentExecutionSurface::Direct {
        return Err(
            "WORKBENCH_WORKSPACE_DIRECT_REQUIRED: non-terminal sessions require Direct execution"
                .into(),
        );
    }
    let Some(profile_id) = target.profile_id.as_deref().filter(|id| !id.is_empty()) else {
        return Err(
            "DIRECT_REMOTE_TARGET_INVALID: direct remote sessions require a saved profile".into(),
        );
    };
    let valid_session = target.session_id == format!("direct-{profile_id}");
    let valid_target = target.target_id == format!("project-remote-{profile_id}")
        || target.target_id == format!("profile-{profile_id}");
    if !valid_session || !valid_target {
        return Err(
            "DIRECT_REMOTE_TARGET_INVALID: direct remote target_id and session_id must match profile_id"
                .into(),
        );
    }
    Ok(())
}

pub(super) fn apply_connection_sandbox(
    app: &AppHandle,
    request: &mut CreateAgentSessionRequest,
    bypass_local_sandbox: bool,
) -> Result<Option<(super::LocalSandboxKind, String)>, String> {
    prepare_workbench_workspace_target(app, request)?;
    validate_direct_remote_target_request(request)?;
    let ask_only_workbench = is_workbench_ask_only_request(request);
    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    if super::native::mac_sandbox_trial_active() {
        if let Some(target) = request
            .target
            .as_mut()
            .filter(|target| target.kind == "local" && !ask_only_workbench)
        {
            require_mac_sandbox_direct(target, request.execution_surface)?;
            let workspace = crate::commands::terminal_acceptance_directory()?.join("home");
            let workspace = workspace
                .to_str()
                .ok_or("Expected a UTF-8 managed workspace")?;
            if target.cwd.as_deref().is_some_and(|cwd| cwd != workspace)
                || target
                    .local_root
                    .as_deref()
                    .is_some_and(|root| root != workspace)
            {
                return Err("MAC_SANDBOX_PREVIEW_MANAGED_ROOT_REQUIRED: select the managed preview workspace".into());
            }
            target.cwd = Some(workspace.into());
        }
    }
    let Some(target) = request.target.as_mut() else {
        return Ok(None);
    };
    let mut created_local_sandbox: Option<(super::LocalSandboxKind, String)> = None;
    target.remote_sandbox_required = None;
    #[cfg(windows)]
    if target.kind == "local"
        && !ask_only_workbench
        && !bypass_local_sandbox
        && target.local_sandbox_required.is_none()
    {
        let db = app.state::<crate::db::Database>();
        if db.agent_sandbox_enabled()? {
            target.local_sandbox_required = Some(super::LocalSandboxKind::WindowsAppContainer);
        }
    }
    #[cfg(target_os = "macos")]
    if target.kind == "local" && !ask_only_workbench {
        let trial_active = {
            #[cfg(all(
                feature = "native-input-acceptance",
                debug_assertions,
                target_arch = "aarch64"
            ))]
            {
                super::native::mac_sandbox_trial_active()
            }
            #[cfg(not(all(
                feature = "native-input-acceptance",
                debug_assertions,
                target_arch = "aarch64"
            )))]
            {
                false
            }
        };
        if !trial_active && !bypass_local_sandbox && target.local_sandbox_required.is_none() {
            let db = app.state::<crate::db::Database>();
            if db.agent_sandbox_enabled()? && super::native::mac_sandbox::is_launcher_bundled() {
                let resource_dir = app.path().resource_dir().ok();
                let home = app.path().home_dir().map_err(|error| {
                    format!("LOCAL_SANDBOX_UNAVAILABLE: failed to resolve home directory: {error}")
                })?;
                let data_dir = crate::shellspan_data_dir(&home);
                super::native::mac_sandbox::probe_local_sandbox(
                    &data_dir,
                    resource_dir.as_deref(),
                )?;
                target.local_sandbox_required = Some(super::LocalSandboxKind::MacNono);
            }
        }
    }
    match target.local_sandbox_required {
        Some(super::LocalSandboxKind::WindowsAppContainer) => {
            if target.kind != "local"
                || ask_only_workbench
                || request.execution_surface != super::AgentExecutionSurface::Direct
            {
                return Err(
                    "WINDOWS_SANDBOX_DIRECT_REQUIRED: select a local Direct Agent session".into(),
                );
            }
            #[cfg(windows)]
            {
                let database = app.state::<crate::db::Database>();
                database.require_agent_sandbox_enabled()?;
                let home = app.path().home_dir().map_err(|error| error.to_string())?;
                let data_dir = crate::shellspan_data_dir(&home);
                let import_source = target
                    .local_root
                    .as_deref()
                    .or(target.cwd.as_deref())
                    .and_then(|candidate| {
                        super::native::sandbox_sync::is_importable_project_root(
                            std::path::Path::new(candidate),
                            &home,
                            &data_dir,
                        )
                    });
                let workspace = super::native::windows_sandbox::create_workspace(
                    &data_dir,
                    &request.session_id,
                )?;
                target.cwd = Some(workspace.clone());
                target.local_root = Some(workspace.clone());
                target.source_root = import_source
                    .as_ref()
                    .and_then(|path| path.to_str().map(str::to_owned));
                created_local_sandbox = Some((
                    super::LocalSandboxKind::WindowsAppContainer,
                    workspace.clone(),
                ));
                if let Some(source_root) = import_source {
                    let ws_path = std::path::Path::new(&workspace);
                    let baseline =
                        super::native::sandbox_sync::baseline_path_for_workspace(ws_path);
                    if let Err(error) = super::native::sandbox_sync::import_source_into_workspace(
                        &source_root,
                        ws_path,
                        &baseline,
                    ) {
                        rollback_created_local_sandbox(app, created_local_sandbox);
                        return Err(error);
                    }
                }
                use super::AgentSessionEffect::*;
                let allowed = |name: &str| LOCAL_SANDBOX_ALLOWED_TOOLS.contains(&name);
                if let Some(scope) = request.capability_scope.as_mut() {
                    if scope.tool_names.iter().any(|name| !allowed(name)) {
                        rollback_created_local_sandbox(app, created_local_sandbox);
                        return Err("LOCAL_SANDBOX_OPERATION_UNSUPPORTED".into());
                    }
                } else {
                    request.capability_scope = Some(super::AgentCapabilityScope {
                        tool_names: LOCAL_SANDBOX_ALLOWED_TOOLS
                            .iter()
                            .map(|name| (*name).to_owned())
                            .collect(),
                        effects: vec![
                            None,
                            ReadOnly,
                            SensitiveRead,
                            StateChange,
                            Destructive,
                            ExternalSideEffect,
                            Unknown,
                        ],
                        target_ids: vec![target.target_id.clone()],
                    });
                }
            }
            #[cfg(not(windows))]
            return Err(
                "WINDOWS_SANDBOX_UNAVAILABLE: the session requires Windows AppContainer".into(),
            );
        }
        Some(super::LocalSandboxKind::MacNono) => {
            if target.kind != "local"
                || ask_only_workbench
                || (request.execution_surface != super::AgentExecutionSurface::Direct
                    && !super::LocalSandboxKind::MacNono.supports_visible_pty())
            {
                return Err(
                    "MAC_SANDBOX_DIRECT_REQUIRED: select a local terminal Agent session".into(),
                );
            }
            #[cfg(target_os = "macos")]
            {
                let database = app.state::<crate::db::Database>();
                database.require_agent_sandbox_enabled()?;
                let resource_dir = app.path().resource_dir().ok();
                super::native::mac_sandbox::resolve_verified_launcher(resource_dir.as_deref())?;
                let home = app.path().home_dir().map_err(|error| error.to_string())?;
                let data_dir = crate::shellspan_data_dir(&home);
                let import_source = target
                    .local_root
                    .as_deref()
                    .or(target.cwd.as_deref())
                    .and_then(|candidate| {
                        super::native::sandbox_sync::is_importable_project_root(
                            std::path::Path::new(candidate),
                            &home,
                            &data_dir,
                        )
                    });
                let workspace =
                    super::native::mac_sandbox::create_workspace(&data_dir, &request.session_id)?;
                target.cwd = Some(workspace.clone());
                target.local_root = Some(workspace.clone());
                target.source_root = import_source
                    .as_ref()
                    .and_then(|path| path.to_str().map(str::to_owned));
                created_local_sandbox = Some((super::LocalSandboxKind::MacNono, workspace.clone()));
                if let Some(source_root) = import_source {
                    let ws_path = std::path::Path::new(&workspace);
                    let baseline =
                        super::native::sandbox_sync::baseline_path_for_workspace(ws_path);
                    if let Err(error) = super::native::sandbox_sync::import_source_into_workspace(
                        &source_root,
                        ws_path,
                        &baseline,
                    ) {
                        rollback_created_local_sandbox(app, created_local_sandbox);
                        return Err(error);
                    }
                }
                use super::AgentSessionEffect::*;
                let allowed = |name: &str| LOCAL_SANDBOX_ALLOWED_TOOLS.contains(&name);
                if let Some(scope) = request.capability_scope.as_mut() {
                    if scope.tool_names.iter().any(|name| !allowed(name)) {
                        rollback_created_local_sandbox(app, created_local_sandbox);
                        return Err("LOCAL_SANDBOX_OPERATION_UNSUPPORTED".into());
                    }
                } else {
                    request.capability_scope = Some(super::AgentCapabilityScope {
                        tool_names: LOCAL_SANDBOX_ALLOWED_TOOLS
                            .iter()
                            .map(|name| (*name).to_owned())
                            .collect(),
                        effects: vec![
                            None,
                            ReadOnly,
                            SensitiveRead,
                            StateChange,
                            Destructive,
                            ExternalSideEffect,
                            Unknown,
                        ],
                        target_ids: vec![target.target_id.clone()],
                    });
                }
            }
            #[cfg(not(target_os = "macos"))]
            return Err(
                "LOCAL_SANDBOX_UNAVAILABLE: macOS managed local sandbox is not available on this platform"
                    .into(),
            );
        }
        None => {}
    }
    if target.kind != "remote" {
        return Ok(created_local_sandbox);
    }
    let native = super::native_adapter::target_native(target)?;
    let db = app.state::<crate::db::Database>();
    let known_hosts = crate::known_hosts::known_hosts_path(app)?;
    let binding = crate::remote_sandbox::binding_for_target(&native, &db, &known_hosts)?;
    let policy = binding.and_then(|binding| binding.state.policy);
    target.remote_sandbox_required = Some(policy.is_some());
    if let Some(policy) = policy {
        if request.execution_surface != super::AgentExecutionSurface::Direct {
            return Err(crate::remote_sandbox::DIRECT_REQUIRED.into());
        }
        apply_remote_sandbox_root(target, &policy)?;
    }
    Ok(created_local_sandbox)
}

fn apply_remote_sandbox_root(
    target: &mut super::AgentSessionTarget,
    policy: &crate::remote_sandbox::Policy,
) -> Result<(), String> {
    if target
        .root_path
        .as_deref()
        .is_none_or(|root| !policy.contains(root))
    {
        if target.target_id.starts_with("project-remote-") {
            return Err(
                "SANDBOX_WORKSPACE_MISMATCH: the selected remote project directory is outside the configured remote sandbox workspace"
                    .into(),
            );
        }
        target.root_path = Some(policy.workspace.clone());
    }
    Ok(())
}

#[cfg(all(
    feature = "native-input-acceptance",
    debug_assertions,
    target_os = "macos",
    target_arch = "aarch64"
))]
fn require_mac_sandbox_direct(
    target: &super::AgentSessionTarget,
    surface: super::AgentExecutionSurface,
) -> Result<(), String> {
    if target.kind == "local"
        && !is_workbench_ask_only_target(target)
        && surface != super::AgentExecutionSurface::Direct
    {
        return Err(
            "MAC_SANDBOX_PREVIEW_DIRECT_ONLY: use Direct execution in the managed workspace".into(),
        );
    }
    Ok(())
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalSandboxStatus {
    pub(crate) supported: bool,
    pub(crate) supports_visible_pty: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) kind: Option<super::LocalSandboxKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
}

#[cfg(target_os = "macos")]
fn mac_sandbox_visible_pty_available(app: &AppHandle) -> bool {
    let shell_integration_enabled = app
        .try_state::<AgentRuntime>()
        .and_then(|runtime| {
            runtime
                .terminal_broker()
                .effective_local_shell_integration_enabled()
                .ok()
        })
        .unwrap_or(false);
    super::LocalSandboxKind::MacNono.supports_visible_pty()
        && shell_integration_enabled
        && crate::terminal_command::artifacts::resource_root(app).is_ok()
}

#[tauri::command]
pub(crate) fn agent_runtime_local_sandbox_status(app: AppHandle) -> LocalSandboxStatus {
    #[cfg(windows)]
    {
        let _ = app;
        LocalSandboxStatus {
            supported: true,
            supports_visible_pty: false,
            kind: Some(super::LocalSandboxKind::WindowsAppContainer),
            reason: None,
        }
    }
    #[cfg(target_os = "macos")]
    {
        let resource_dir = app.path().resource_dir().ok();
        let home = match app.path().home_dir() {
            Ok(home) => home,
            Err(error) => {
                return LocalSandboxStatus {
                    supported: false,
                    supports_visible_pty: false,
                    kind: None,
                    reason: Some(format!(
                        "LOCAL_SANDBOX_UNAVAILABLE: failed to resolve home directory: {error}"
                    )),
                };
            }
        };
        let data_dir = crate::shellspan_data_dir(&home);
        match super::native::mac_sandbox::probe_local_sandbox(&data_dir, resource_dir.as_deref()) {
            Ok(()) => {
                let supports_visible_pty = mac_sandbox_visible_pty_available(&app);
                LocalSandboxStatus {
                    supported: true,
                    supports_visible_pty,
                    kind: Some(super::LocalSandboxKind::MacNono),
                    reason: None,
                }
            }
            Err(error) => LocalSandboxStatus {
                supported: false,
                supports_visible_pty: false,
                kind: None,
                reason: Some(error),
            },
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = app;
        LocalSandboxStatus {
            supported: false,
            supports_visible_pty: false,
            kind: None,
            reason: Some("LOCAL_SANDBOX_UNAVAILABLE: unsupported platform".into()),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SandboxApplyInput {
    session_id: String,
    #[serde(default)]
    paths: Option<Vec<String>>,
    #[serde(default)]
    allow_overwrite_conflicts: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SandboxDiscardInput {
    session_id: String,
    #[serde(default)]
    paths: Option<Vec<String>>,
}

fn resolve_local_sandbox_workspace_for_session(
    runtime: &AgentRuntime,
    session_id: &str,
    require_idle: bool,
) -> Result<std::path::PathBuf, String> {
    let snapshot = runtime.session(session_id)?;
    if require_idle
        && (snapshot.status != super::AgentSessionStatus::Idle
            || snapshot.uncertain_native_effects
            || snapshot.recovery.kind == super::AgentRecoveryCheckpointKind::WaitingApproval)
    {
        return Err(
            "SANDBOX_SYNC_BUSY: wait for the Agent session to become idle before applying sandbox changes"
                .into(),
        );
    }
    let target = snapshot
        .header
        .target
        .ok_or_else(|| "Agent Session has no target".to_string())?;
    if !target.requires_local_sandbox() {
        return Err("Agent Session is not using a managed local sandbox".into());
    }
    let cwd = target
        .cwd
        .ok_or_else(|| "Managed local sandbox workspace is missing".to_string())?;
    Ok(std::path::PathBuf::from(cwd))
}

#[tauri::command]
pub(crate) fn agent_runtime_sandbox_diff(
    runtime: State<'_, AgentRuntime>,
    session_id: String,
) -> Result<Option<super::native::sandbox_sync::SandboxDiffReport>, String> {
    let workspace = resolve_local_sandbox_workspace_for_session(&runtime, &session_id, false)?;
    let baseline = super::native::sandbox_sync::baseline_path_for_workspace(&workspace);
    if !baseline.exists() {
        return Ok(None);
    }
    super::native::sandbox_sync::diff_workspace_against_baseline(&workspace, &baseline).map(Some)
}

#[tauri::command]
pub(crate) fn agent_runtime_sandbox_file_diff(
    runtime: State<'_, AgentRuntime>,
    session_id: String,
    path: String,
) -> Result<super::native::sandbox_sync::SandboxFileDiffPreview, String> {
    let workspace = resolve_local_sandbox_workspace_for_session(&runtime, &session_id, false)?;
    let baseline = super::native::sandbox_sync::baseline_path_for_workspace(&workspace);
    super::native::sandbox_sync::diff_file_preview(&workspace, &baseline, &path)
}

#[tauri::command]
pub(crate) fn agent_runtime_sandbox_apply(
    runtime: State<'_, AgentRuntime>,
    input: SandboxApplyInput,
) -> Result<super::native::sandbox_sync::SandboxApplyReport, String> {
    let workspace = resolve_local_sandbox_workspace_for_session(&runtime, &input.session_id, true)?;
    let baseline = super::native::sandbox_sync::baseline_path_for_workspace(&workspace);
    super::native::sandbox_sync::apply_workspace_changes(
        &workspace,
        &baseline,
        input.paths.as_deref(),
        input.allow_overwrite_conflicts,
    )
}

#[tauri::command]
pub(crate) fn agent_runtime_sandbox_workspace_info(
    runtime: State<'_, AgentRuntime>,
    session_id: String,
) -> Result<super::native::sandbox_sync::SandboxWorkspaceSourceInfo, String> {
    let workspace = resolve_local_sandbox_workspace_for_session(&runtime, &session_id, false)?;
    let baseline = super::native::sandbox_sync::baseline_path_for_workspace(&workspace);
    Ok(super::native::sandbox_sync::read_workspace_source_info(
        &baseline,
    ))
}

#[tauri::command]
pub(crate) async fn agent_runtime_sandbox_discard(
    runtime: State<'_, AgentRuntime>,
    input: SandboxDiscardInput,
) -> Result<super::native::sandbox_sync::SandboxDiscardReport, String> {
    let workspace = resolve_local_sandbox_workspace_for_session(&runtime, &input.session_id, true)?;
    let baseline = super::native::sandbox_sync::baseline_path_for_workspace(&workspace);
    let paths = input.paths;
    tokio::task::spawn_blocking(move || {
        super::native::sandbox_sync::discard_workspace_changes(
            &workspace,
            &baseline,
            paths.as_deref(),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn agent_runtime_allow_session_sandbox_domain(
    runtime: State<'_, AgentRuntime>,
    session_id: String,
    domain: String,
) -> Result<Vec<String>, String> {
    let snapshot = runtime.session(&session_id)?;
    let is_local_sandbox = snapshot
        .header
        .target
        .as_ref()
        .is_some_and(super::AgentSessionTarget::requires_local_sandbox);
    if !is_local_sandbox {
        return Err("Agent Session is not using a managed local sandbox".into());
    }
    runtime
        .native_engine()
        .allow_session_sandbox_domain(&session_id, &domain)
}

#[tauri::command]
pub(crate) fn agent_runtime_session_sandbox_domains(
    runtime: State<'_, AgentRuntime>,
    session_id: String,
) -> Result<Vec<String>, String> {
    Ok(runtime.native_engine().session_sandbox_domains(&session_id))
}

#[tauri::command]
pub(crate) async fn agent_runtime_sandbox_storage_stats(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
) -> Result<super::native::sandbox_sync::SandboxStorageStats, String> {
    #[cfg(target_os = "macos")]
    {
        let home = app.path().home_dir().map_err(|error| error.to_string())?;
        let data_dir = crate::shellspan_data_dir(&home);
        let active_cwds = runtime.active_local_sandbox_cwds(super::LocalSandboxKind::MacNono)?;
        tokio::task::spawn_blocking(move || {
            super::native::mac_sandbox::storage_stats(&data_dir, &active_cwds)
        })
        .await
        .map_err(|error| error.to_string())
    }
    #[cfg(windows)]
    {
        let home = app.path().home_dir().map_err(|error| error.to_string())?;
        let data_dir = crate::shellspan_data_dir(&home);
        let active_cwds =
            runtime.active_local_sandbox_cwds(super::LocalSandboxKind::WindowsAppContainer)?;
        tokio::task::spawn_blocking(move || {
            super::native::windows_sandbox::storage_stats(&data_dir, &active_cwds)
        })
        .await
        .map_err(|error| error.to_string())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (app, runtime);
        Ok(super::native::sandbox_sync::SandboxStorageStats::default())
    }
}

#[tauri::command]
pub(crate) async fn agent_runtime_cleanup_sandbox_workspaces(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
) -> Result<super::native::sandbox_sync::SandboxCleanupReport, String> {
    #[cfg(target_os = "macos")]
    {
        let home = app.path().home_dir().map_err(|error| error.to_string())?;
        let data_dir = crate::shellspan_data_dir(&home);
        let active_cwds = runtime.active_local_sandbox_cwds(super::LocalSandboxKind::MacNono)?;
        tokio::task::spawn_blocking(move || {
            super::native::mac_sandbox::cleanup_reclaimable_workspaces(&data_dir, &active_cwds)
        })
        .await
        .map_err(|error| error.to_string())
    }
    #[cfg(windows)]
    {
        let home = app.path().home_dir().map_err(|error| error.to_string())?;
        let data_dir = crate::shellspan_data_dir(&home);
        let active_cwds =
            runtime.active_local_sandbox_cwds(super::LocalSandboxKind::WindowsAppContainer)?;
        tokio::task::spawn_blocking(move || {
            super::native::windows_sandbox::cleanup_reclaimable_workspaces(&data_dir, &active_cwds)
        })
        .await
        .map_err(|error| error.to_string())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (app, runtime);
        Ok(super::native::sandbox_sync::SandboxCleanupReport::default())
    }
}

#[tauri::command]
pub(crate) async fn agent_runtime_list_file_checkpoints(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    session_id: String,
) -> Result<Vec<super::AgentFileCheckpointNative>, String> {
    configure_runtime(&app, &runtime)?;
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || {
        let snapshot = runtime.session(&session_id)?;
        runtime
            .native_engine()
            .list_file_checkpoints(&snapshot.header.task_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_preview_file_checkpoint(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, CredentialManager>,
    session_id: String,
    checkpoint_id: String,
) -> Result<super::FileCheckpointDiffPreview, String> {
    configure_runtime(&app, &runtime)?;
    let database = app.state::<crate::db::Database>().inner().clone();
    let credentials = credentials.inner().clone();
    let known_hosts_path = crate::known_hosts::known_hosts_path(&app)?;
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || {
        let snapshot = runtime.session(&session_id)?;
        let target = snapshot
            .header
            .target
            .as_ref()
            .ok_or_else(|| "Agent Session has no target".to_string())?;
        let native_target = super::native_adapter::target_native(target)?;
        let sandbox = crate::remote_sandbox::binding_for_target(
            &native_target,
            &database,
            &known_hosts_path,
        )?;
        runtime.native_engine().preview_file_checkpoint(
            &snapshot.header.task_id,
            &checkpoint_id,
            &native_target,
            &database,
            &credentials,
            &known_hosts_path,
            sandbox.as_ref(),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_restore_file_checkpoint(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, CredentialManager>,
    session_id: String,
    checkpoint_id: String,
    allow_conflict_overwrite: Option<bool>,
) -> Result<super::FileCheckpointRestoreResult, String> {
    configure_runtime(&app, &runtime)?;
    let database = app.state::<crate::db::Database>().inner().clone();
    let credentials = credentials.inner().clone();
    let known_hosts_path = crate::known_hosts::known_hosts_path(&app)?;
    let runtime = runtime.inner().clone();
    let force = allow_conflict_overwrite.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let (_guard, snapshot) = runtime.acquire_checkpoint_restore_guard(&session_id)?;
        let target = snapshot
            .header
            .target
            .as_ref()
            .ok_or_else(|| "Agent Session has no target".to_string())?;
        let native_target = super::native_adapter::target_native(target)?;
        let sandbox = crate::remote_sandbox::binding_for_target(
            &native_target,
            &database,
            &known_hosts_path,
        )?;
        if sandbox.as_ref().is_some_and(|b| {
            b.state.policy.as_ref().is_some_and(|p| {
                matches!(
                    p.mode,
                    crate::remote_sandbox::Mode::ClientReadOnly
                        | crate::remote_sandbox::Mode::ReadOnly
                )
            })
        }) {
            return Err(
                "SANDBOX_READ_ONLY: read-only SSH sandbox does not permit file rollback".into(),
            );
        }
        runtime.native_engine().restore_file_checkpoint(
            &snapshot.header.task_id,
            &checkpoint_id,
            &native_target,
            &database,
            &credentials,
            &known_hosts_path,
            sandbox.as_ref(),
            force,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_restore_file_checkpoints_batch(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, CredentialManager>,
    session_id: String,
    checkpoint_ids: Vec<String>,
    allow_conflict_overwrite: Option<bool>,
) -> Result<super::FileCheckpointBatchRestoreResult, String> {
    configure_runtime(&app, &runtime)?;
    let database = app.state::<crate::db::Database>().inner().clone();
    let credentials = credentials.inner().clone();
    let known_hosts_path = crate::known_hosts::known_hosts_path(&app)?;
    let runtime = runtime.inner().clone();
    let force = allow_conflict_overwrite.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let (_guard, snapshot) = runtime.acquire_checkpoint_restore_guard(&session_id)?;
        let target = snapshot
            .header
            .target
            .as_ref()
            .ok_or_else(|| "Agent Session has no target".to_string())?;
        let native_target = super::native_adapter::target_native(target)?;
        let sandbox = crate::remote_sandbox::binding_for_target(
            &native_target,
            &database,
            &known_hosts_path,
        )?;
        if sandbox.as_ref().is_some_and(|b| {
            b.state.policy.as_ref().is_some_and(|p| {
                matches!(
                    p.mode,
                    crate::remote_sandbox::Mode::ClientReadOnly
                        | crate::remote_sandbox::Mode::ReadOnly
                )
            })
        }) {
            return Err(
                "SANDBOX_READ_ONLY: read-only SSH sandbox does not permit file rollback".into(),
            );
        }
        runtime.native_engine().restore_file_checkpoints_batch(
            &snapshot.header.task_id,
            &checkpoint_ids,
            &native_target,
            &database,
            &credentials,
            &known_hosts_path,
            sandbox.as_ref(),
            force,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentTerminalReconnectInput {
    session_id: String,
    previous_session_id: String,
    terminal_session_id: String,
}

#[tauri::command]
pub(crate) async fn agent_runtime_reconnect_terminal(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    sessions: State<'_, crate::models::SessionManager>,
    input: AgentTerminalReconnectInput,
) -> Result<AgentSessionSnapshot, String> {
    for value in [
        &input.session_id,
        &input.previous_session_id,
        &input.terminal_session_id,
    ] {
        super::session::validate_identifier(value, "sessionId")?;
    }
    let runtime = runtime.inner().clone();
    let sessions = sessions.inner().clone();
    let database = app.state::<crate::db::Database>().inner().clone();
    tokio::task::spawn_blocking(move || {
        configure_runtime(&app, &runtime)?;
        let default_permission_mode = super::runtime::load_default_agent_permission_mode(&database);
        runtime.reconnect_terminal(
            &sessions,
            &input.session_id,
            &input.previous_session_id,
            &input.terminal_session_id,
            default_permission_mode,
        )
    })
    .await
    .map_err(|error| format!("terminal reconnect worker failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn agent_runtime_spawn_subagent(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, CredentialManager>,
    request: AgentSubagentSpawnRequest,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.configure_credentials(credentials.inner().clone())?;
    runtime.spawn_subagent(request).await
}

#[tauri::command]
pub(crate) async fn agent_runtime_send_child_input(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, CredentialManager>,
    request: AgentChildInputRequest,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.configure_credentials(credentials.inner().clone())?;
    runtime.send_child_input(request).await
}

#[tauri::command]
pub(crate) fn agent_runtime_inspect_child_agent(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    request: AgentChildRequest,
) -> Result<AgentChildInspection, String> {
    configure_runtime(&app, &runtime)?;
    runtime.inspect_child_agent(request)
}

#[tauri::command]
pub(crate) async fn agent_runtime_cancel_child_agent(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    request: AgentChildRequest,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.cancel_child_agent(request).await
}

#[tauri::command]
pub(crate) fn agent_runtime_fleet_plan(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    request: AgentFleetPlanRequest,
) -> Result<AgentFleetInspection, String> {
    configure_runtime(&app, &runtime)?;
    runtime.plan_fleet(request)
}

#[tauri::command]
pub(crate) async fn agent_runtime_fleet_start(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    request: AgentFleetControlRequest,
) -> Result<AgentFleetInspection, String> {
    configure_runtime(&app, &runtime)?;
    runtime.start_fleet(request).await
}

#[tauri::command]
pub(crate) async fn agent_runtime_fleet_resume(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    request: AgentFleetControlRequest,
) -> Result<AgentFleetInspection, String> {
    configure_runtime(&app, &runtime)?;
    runtime.start_fleet(request).await
}

#[tauri::command]
pub(crate) fn agent_runtime_fleet_pause(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    request: AgentFleetControlRequest,
) -> Result<AgentFleetInspection, String> {
    configure_runtime(&app, &runtime)?;
    runtime.pause_fleet(request)
}

#[tauri::command]
pub(crate) async fn agent_runtime_fleet_abort(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    request: AgentFleetControlRequest,
) -> Result<AgentFleetInspection, String> {
    configure_runtime(&app, &runtime)?;
    runtime.abort_fleet(request).await
}

#[tauri::command]
pub(crate) fn agent_runtime_fleet_reconcile(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    request: AgentFleetReconcileRequest,
) -> Result<AgentFleetInspection, String> {
    configure_runtime(&app, &runtime)?;
    runtime.reconcile_fleet(request)
}

#[tauri::command]
pub(crate) async fn agent_runtime_preview_session_rewind(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, CredentialManager>,
    session_id: String,
    target_message_id: String,
) -> Result<super::AgentSessionRewindPreview, String> {
    configure_runtime(&app, &runtime)?;
    let database = app.state::<crate::db::Database>().inner().clone();
    let credentials = credentials.inner().clone();
    let known_hosts_path = crate::known_hosts::known_hosts_path(&app)?;
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || {
        runtime.preview_session_rewind_with_checkpoints(
            &session_id,
            &target_message_id,
            &database,
            &credentials,
            &known_hosts_path,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_rewind_session(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, CredentialManager>,
    session_id: String,
    target_message_id: String,
    rollback_files: Option<bool>,
) -> Result<super::AgentSessionRewindResult, String> {
    configure_runtime(&app, &runtime)?;
    let database = app.state::<crate::db::Database>().inner().clone();
    let credentials = credentials.inner().clone();
    let known_hosts_path = crate::known_hosts::known_hosts_path(&app)?;
    let runtime = runtime.inner().clone();
    let rollback = rollback_files.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        runtime.rewind_session_with_checkpoints(
            &session_id,
            &target_message_id,
            rollback,
            &database,
            &credentials,
            &known_hosts_path,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_compact_session(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    session_id: String,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.compact_session(&session_id).await
}

#[tauri::command]
pub(crate) fn agent_runtime_start(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, CredentialManager>,
    input: AgentRuntimeStartInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.configure_credentials(credentials.inner().clone())?;
    let selected = runtime.session(&input.session_id)?.header.model_selection;
    let selection = selected
        .map(|s| crate::llm::routes::ModelSelection {
            route_id: s.route_id,
            model_id: s.model_id,
            reasoning_effort: s.reasoning_effort,
        })
        .unwrap_or(input.selection);
    let llm = app.state::<crate::llm::runtime::LlmRuntime>();
    let routes = llm.routes.snapshot()?;
    let route = routes.route(&selection.route_id)?;
    let provider = route.provider(&selection)?;
    let api_key = llm.routes.credential(route)?;
    runtime.start(&input.session_id, provider, api_key)
}

#[tauri::command]
pub(crate) fn agent_runtime_select_model(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    _credentials: State<'_, CredentialManager>,
    input: AgentRuntimeModelSelectionInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    let llm = app.state::<crate::llm::runtime::LlmRuntime>();
    let snapshot = llm.routes.snapshot()?;
    let route = snapshot.route(&input.selection.route_id)?;
    let provider = route.provider(&input.selection)?;
    let api_key = llm.routes.credential(route)?;
    runtime.select_model(&input.session_id, provider, api_key)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentPermissionInput {
    session_id: String,
    mode: super::AgentSessionPermissionMode,
}

#[tauri::command]
pub(crate) fn agent_runtime_set_permission(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentPermissionInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.set_permission_mode(&input.session_id, input.mode)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentProjectRootInput {
    session_id: String,
    root: String,
}

#[tauri::command]
pub(crate) fn agent_runtime_bind_project_root(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentProjectRootInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    let snapshot = runtime.session(&input.session_id)?;
    let root = if snapshot
        .header
        .target
        .as_ref()
        .is_some_and(|target| target.kind == "local")
    {
        let home = app.path().home_dir().map_err(|error| {
            format!("WORKBENCH_WORKSPACE_INVALID: failed to resolve home directory: {error}")
        })?;
        let data_dir = crate::shellspan_data_dir(&home);
        validate_workbench_local_root(&input.root, &home, &data_dir)?
    } else {
        input.root
    };
    runtime.bind_project_root(&input.session_id, root)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentExecutionSurfaceInput {
    session_id: String,
    surface: super::AgentExecutionSurface,
}

#[tauri::command]
pub(crate) async fn agent_runtime_set_execution_surface(
    app: AppHandle,
    sessions: State<'_, crate::models::SessionManager>,
    runtime: State<'_, AgentRuntime>,
    input: AgentExecutionSurfaceInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    let snapshot = runtime.session(&input.session_id)?;
    if input.surface == super::AgentExecutionSurface::BoundTerminal {
        let Some(target) = &snapshot.header.target else {
            return Err("BoundTerminal execution requires a real terminal target".into());
        };
        if target.target_id == super::prompt::WORKBENCH_ASK_TARGET_ID
            || target.session_id == super::prompt::WORKBENCH_ASK_TARGET_ID
            || target.session_id.starts_with("direct-")
        {
            return Err(
                "WORKBENCH_WORKSPACE_DIRECT_REQUIRED: non-terminal sessions require Direct execution"
                    .into(),
            );
        }
        #[cfg(all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ))]
        if super::native::mac_sandbox_trial_active() {
            if let Some(target) = &snapshot.header.target {
                require_mac_sandbox_direct(target, input.surface)?;
            }
        }
        if let Some(target) = &snapshot.header.target {
            if let Some(kind) = target.local_sandbox_required {
                if !kind.supports_visible_pty() {
                    return Err(kind.direct_required_error().into());
                }
                #[cfg(target_os = "macos")]
                if kind == super::event::LocalSandboxKind::MacNono
                    && !mac_sandbox_visible_pty_available(&app)
                {
                    return Err(
                        "LOCAL_SANDBOX_VISIBLE_PTY_UNAVAILABLE: managed sandbox visible terminal prerequisites are unavailable"
                            .into(),
                    );
                }
            }
        }
        if let Some(target) = snapshot
            .header
            .target
            .filter(|target| target.kind == "remote")
        {
            let database = app.state::<crate::db::Database>();
            let known_hosts = crate::known_hosts::known_hosts_path(&app)?;
            let native = super::native_adapter::target_native(&target)?;
            let binding =
                crate::remote_sandbox::binding_for_target(&native, &database, &known_hosts)?;
            if target.remote_sandbox_required == Some(true)
                || binding.is_some_and(|binding| binding.state.policy.is_some())
            {
                return Err(crate::remote_sandbox::DIRECT_REQUIRED.into());
            }
        }
    } else if snapshot.header.target.as_ref().is_some_and(|target| {
        target.local_sandbox_required == Some(super::event::LocalSandboxKind::MacNono)
    }) {
        // Release any live sandbox PTY lease before returning to Direct mode so
        // Direct commands do not contend on the managed directory guard lock.
        let active = runtime
            .terminal_broker()
            .active_sandbox_transports_for_agent(&input.session_id)?;
        for (transport_id, _) in active {
            let _ = runtime.close_terminal(&sessions, &transport_id).await;
        }
    }
    runtime.set_execution_surface(&input.session_id, input.surface)
}

#[tauri::command]
pub(crate) fn agent_runtime_answer_question(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, CredentialManager>,
    input: super::user_questions::AnswerQuestionInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.configure_credentials(credentials.inner().clone())?;
    runtime.answer_question(input, Some(credentials.inner()))
}

#[tauri::command]
pub(crate) async fn agent_runtime_followup(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    let client_submission_id = input
        .client_submission_id
        .unwrap_or_else(|| input.message_id.clone());
    let snapshot = runtime.receive_submission(
        &input.session_id,
        input.message_id,
        client_submission_id.clone(),
        input.content,
        input.terminal_context,
        super::AgentInboxLane::NextTurn,
        input.paused,
        input.target_turn_id.as_deref(),
    )?;
    runtime.generate_session_title(&input.session_id, client_submission_id);
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn agent_runtime_steer(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    let client_submission_id = input
        .client_submission_id
        .unwrap_or_else(|| input.message_id.clone());
    let snapshot = runtime.receive_submission(
        &input.session_id,
        input.message_id,
        client_submission_id.clone(),
        input.content,
        input.terminal_context,
        super::AgentInboxLane::NextStep,
        input.paused,
        input.target_turn_id.as_deref(),
    )?;
    runtime.generate_session_title(&input.session_id, client_submission_id);
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn agent_runtime_mutate_inbox(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentInboxMutationInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.mutate_inbox(input))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn agent_runtime_rename_session(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionRenameInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.rename_session(input)
}

#[tauri::command]
pub(crate) fn agent_runtime_inject(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentRuntimeInjectionInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.inject(
        &input.session_id,
        input.message_id,
        input.label,
        input.content,
    )
}

#[tauri::command]
pub(crate) async fn agent_runtime_interrupt(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionIdInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.interrupt(&input.session_id).await
}

#[tauri::command]
pub(crate) async fn agent_runtime_resume(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionIdInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.resume(&input.session_id).await
}

#[tauri::command]
pub(crate) async fn agent_runtime_cancel(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionIdInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.cancel(&input.session_id).await
}

#[tauri::command]
pub(crate) async fn agent_runtime_approve_tool(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentToolDecisionInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.approve_tool(input).await
}

#[tauri::command]
pub(crate) fn agent_runtime_respond_sudo(
    runtime: State<'_, AgentRuntime>,
    prompt_id: uuid::Uuid,
    password: Option<String>,
) -> Result<(), String> {
    runtime.respond_to_sudo_prompt(prompt_id, password.map(zeroize::Zeroizing::new))
}

#[tauri::command]
pub(crate) async fn agent_runtime_reject_tool(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentToolDecisionInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.reject_tool(input).await
}

#[tauri::command]
pub(crate) fn agent_runtime_get_pending_approval_arguments(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentToolDecisionInput,
) -> Result<Option<serde_json::Value>, String> {
    configure_runtime(&app, &runtime)?;
    runtime.pending_approval_arguments(&input)
}

#[tauri::command]
pub(crate) async fn agent_runtime_get_session(
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionIdInput,
) -> Result<AgentSessionSnapshot, String> {
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.session(&input.session_id))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_list_sessions(
    runtime: State<'_, AgentRuntime>,
    request: AgentSessionListRequest,
) -> Result<AgentSessionListPage, String> {
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.sessions(request))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn agent_runtime_archive_session(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionIdInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.archive_session(&input.session_id)
}

#[tauri::command]
pub(crate) async fn agent_runtime_delete_session(
    app: AppHandle,
    sessions: State<'_, crate::models::SessionManager>,
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionIdInput,
) -> Result<(), String> {
    configure_runtime(&app, &runtime)?;
    if let Ok(active) = runtime
        .terminal_broker()
        .active_sandbox_transports_for_agent(&input.session_id)
    {
        for (transport_id, _) in active {
            let _ = runtime.close_terminal(&sessions, &transport_id).await;
        }
    }
    let session_id = input.session_id.clone();
    let runtime = runtime.inner().clone();
    let result = tokio::task::spawn_blocking(move || runtime.delete_session(&session_id))
        .await
        .map_err(|error| error.to_string())?;
    if result.is_ok() {
        if let Some(storage) = app.try_state::<crate::frontend_storage::FrontendStorage>() {
            let _ = storage.delete_session_drafts(&input.session_id);
        }
    }
    result
}

#[tauri::command]
pub(crate) async fn agent_runtime_get_events(
    runtime: State<'_, AgentRuntime>,
    request: AgentSessionEventsRequest,
) -> Result<AgentSessionEventPage, String> {
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.events(request))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_get_committed_events(
    runtime: State<'_, AgentRuntime>,
    request: AgentCommittedEventsRequest,
) -> Result<AgentSessionEventPage, String> {
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.committed_events(request))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_get_artifact(
    runtime: State<'_, AgentRuntime>,
    request: AgentArtifactRequest,
) -> Result<AgentArtifactResponse, String> {
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.artifact(request))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn agent_runtime_inspect_recovery(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentRecoverySessionInput,
) -> Result<AgentRecoveryCheckpoint, String> {
    configure_runtime(&app, &runtime)?;
    runtime.inspect_recovery(&input.session_id)
}

#[tauri::command]
pub(crate) async fn agent_runtime_resume_recovery(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentRecoverySessionInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.resume_recovery(&input.session_id).await
}

#[tauri::command]
pub(crate) async fn agent_runtime_reconcile_recovery(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentRecoveryReconcileInput,
) -> Result<AgentSessionSnapshot, String> {
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        configure_runtime(&app, &runtime)?;
        runtime.reconcile_recovery(input)
    })
    .await
    .map_err(|error| format!("reconciliation task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn agent_runtime_abort_recovery(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentRecoverySessionInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime.abort_recovery(&input.session_id).await
}

#[tauri::command]
pub(crate) async fn agent_runtime_list_skills(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: AgentSessionIdInput,
) -> Result<super::skill_runtime::SkillUserList, String> {
    configure_runtime(&app, &runtime)?;
    runtime.list_skills(&input.session_id).await
}

#[tauri::command]
pub(crate) async fn agent_runtime_resolve_skill_proposal(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    credentials: State<'_, crate::keychain::CredentialManager>,
    input: super::skill_proposals::ResolveSkillProposalInput,
) -> Result<AgentSessionSnapshot, String> {
    configure_runtime(&app, &runtime)?;
    runtime
        .resolve_skill_proposal(input, Some(credentials.inner()))
        .await
}

#[tauri::command]
pub(crate) fn agent_runtime_inspect_skill_target(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: super::skill_proposals::InspectSkillTargetInput,
) -> Result<super::skill_proposals::SkillTargetInspection, String> {
    configure_runtime(&app, &runtime)?;
    runtime.inspect_skill_target(input)
}

#[tauri::command]
pub(crate) async fn agent_runtime_list_managed_skills(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
) -> Result<super::skill_proposals::ManagedSkillCatalog, String> {
    configure_runtime(&app, &runtime)?;
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.list_managed_skills())
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_save_user_skill(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: super::skill_proposals::SaveUserSkillInput,
) -> Result<super::skill_proposals::ManagedSkillItem, String> {
    configure_runtime(&app, &runtime)?;
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.save_user_skill(input))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_delete_user_skill(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: super::skill_proposals::DeleteUserSkillInput,
) -> Result<(), String> {
    configure_runtime(&app, &runtime)?;
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.delete_user_skill(input))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_open_user_skills_dir(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
) -> Result<(), String> {
    configure_runtime(&app, &runtime)?;
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || runtime.open_user_skills_dir())
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn agent_runtime_list_file_references(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: super::file_references::FileReferenceInput,
) -> Result<super::file_references::FileReferenceList, String> {
    configure_runtime(&app, &runtime)?;
    runtime.file_references.list(input).await
}
#[tauri::command]
pub(crate) fn agent_runtime_cancel_file_references(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
    input: super::file_references::FileReferenceCancel,
) -> Result<(), String> {
    configure_runtime(&app, &runtime)?;
    runtime.file_references.cancel(input)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ListAgentMemoriesInput {
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    profile_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ClearAgentMemoriesInput {
    scope: String,
    #[serde(default)]
    profile_id: Option<String>,
}

#[tauri::command]
pub(crate) fn agent_runtime_get_memory_settings(
    db: State<'_, crate::db::Database>,
) -> Result<super::memory::AgentMemorySettings, String> {
    super::memory::get_memory_settings(&db)
}

#[tauri::command]
pub(crate) fn agent_runtime_set_memory_settings(
    db: State<'_, crate::db::Database>,
    input: super::memory::AgentMemorySettings,
) -> Result<super::memory::AgentMemorySettings, String> {
    super::memory::set_memory_settings(&db, input)
}

#[tauri::command]
pub(crate) fn agent_runtime_list_memories(
    db: State<'_, crate::db::Database>,
    input: ListAgentMemoriesInput,
) -> Result<Vec<crate::db::AgentMemoryRow>, String> {
    super::memory::list_memories(&db, input.scope.as_deref(), input.profile_id.as_deref())
}

#[tauri::command]
pub(crate) fn agent_runtime_profile_memory_summary(
    db: State<'_, crate::db::Database>,
    profile_id: String,
) -> Result<super::memory::ProfileMemorySummary, String> {
    super::memory::profile_memory_summary(&db, &profile_id)
}

#[tauri::command]
pub(crate) fn agent_runtime_create_memory(
    db: State<'_, crate::db::Database>,
    input: super::memory::CreateAgentMemoryInput,
) -> Result<crate::db::AgentMemoryRow, String> {
    super::memory::create_manual_memory(&db, input)
}

#[tauri::command]
pub(crate) fn agent_runtime_update_memory(
    db: State<'_, crate::db::Database>,
    input: super::memory::UpdateAgentMemoryInput,
) -> Result<crate::db::AgentMemoryRow, String> {
    super::memory::update_memory(&db, input)
}

#[tauri::command]
pub(crate) fn agent_runtime_delete_memory(
    db: State<'_, crate::db::Database>,
    id: String,
) -> Result<bool, String> {
    db.delete_agent_memory(&id)
}

#[tauri::command]
pub(crate) fn agent_runtime_clear_memories(
    db: State<'_, crate::db::Database>,
    input: ClearAgentMemoriesInput,
) -> Result<usize, String> {
    db.clear_agent_memories(&input.scope, input.profile_id.as_deref())
}

#[tauri::command]
pub(crate) fn agent_runtime_decide_memory_proposal(
    db: State<'_, crate::db::Database>,
    input: super::memory::DecideMemoryProposalInput,
) -> Result<super::memory::DecideMemoryProposalResult, String> {
    super::memory::decide_memory_proposal(&db, input)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProfileApprovalRuleCountInput {
    profile_id: String,
    rule_kind: String,
    rule_key: String,
}

#[tauri::command]
pub(crate) fn agent_runtime_list_profile_approval_rules(
    db: State<'_, crate::db::Database>,
    profile_id: String,
) -> Result<Vec<crate::db::ProfileApprovalRuleRow>, String> {
    db.list_profile_approval_rules(&profile_id)
}

#[tauri::command]
pub(crate) fn agent_runtime_profile_approval_rule_summary(
    db: State<'_, crate::db::Database>,
    profile_id: String,
) -> Result<crate::db::ProfileApprovalRuleSummary, String> {
    db.profile_approval_rule_summary(&profile_id)
}

#[tauri::command]
pub(crate) fn agent_runtime_profile_approval_rule_count(
    db: State<'_, crate::db::Database>,
    input: ProfileApprovalRuleCountInput,
) -> Result<i64, String> {
    db.get_profile_approval_rule_count(&input.profile_id, &input.rule_kind, &input.rule_key)
}

#[tauri::command]
pub(crate) fn agent_runtime_delete_profile_approval_rule(
    db: State<'_, crate::db::Database>,
    id: String,
) -> Result<bool, String> {
    db.delete_profile_approval_rule(&id)
}

#[tauri::command]
pub(crate) fn agent_runtime_clear_profile_approval_rules(
    db: State<'_, crate::db::Database>,
    profile_id: String,
) -> Result<usize, String> {
    db.clear_profile_approval_rules(&profile_id)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ListProfileSessionDigestsInput {
    profile_id: String,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActiveMemoryCounts {
    host_count: usize,
    user_count: usize,
}

#[tauri::command]
pub(crate) fn agent_runtime_list_profile_session_digests(
    db: State<'_, crate::db::Database>,
    input: ListProfileSessionDigestsInput,
) -> Result<Vec<crate::db::AgentSessionDigestRow>, String> {
    let mut rows = db.list_profile_session_digests(
        &input.profile_id,
        input.query.as_deref(),
        input.limit.unwrap_or(25),
    )?;
    for row in &mut rows {
        if let std::borrow::Cow::Owned(cleaned) =
            super::memory::readable_digest_user_request(&row.user_request)
        {
            row.user_request = cleaned;
        }
    }
    Ok(rows)
}

#[tauri::command]
pub(crate) fn agent_runtime_delete_session_digest(
    db: State<'_, crate::db::Database>,
    id: String,
) -> Result<bool, String> {
    db.delete_agent_session_digest(&id)
}

#[tauri::command]
pub(crate) fn agent_runtime_active_memory_counts(
    db: State<'_, crate::db::Database>,
    profile_id: Option<String>,
) -> Result<ActiveMemoryCounts, String> {
    let (host_count, user_count) = db.active_memory_counts(profile_id.as_deref())?;
    Ok(ActiveMemoryCounts {
        host_count,
        user_count,
    })
}

#[cfg(test)]
mod workbench_workspace_tests {
    use super::*;

    fn target(
        cwd: Option<&str>,
        local_root: Option<&str>,
    ) -> crate::agent_runtime::AgentSessionTarget {
        crate::agent_runtime::AgentSessionTarget {
            kind: "local".into(),
            target_id: crate::agent_runtime::prompt::WORKBENCH_ASK_TARGET_ID.into(),
            session_id: crate::agent_runtime::prompt::WORKBENCH_ASK_TARGET_ID.into(),
            label: Some("Workbench".into()),
            profile_id: None,
            host: None,
            port: None,
            username: None,
            cwd: cwd.map(str::to_owned),
            root_path: None,
            local_root: local_root.map(str::to_owned),
            source_root: None,
            remote_sandbox_required: None,
            local_sandbox_required: None,
        }
    }

    #[test]
    fn distinguishes_ask_only_and_mounted_workbench_targets() {
        assert!(is_workbench_ask_only_target(&target(None, None)));
        assert!(is_workbench_ask_only_target(&target(Some("   "), Some(""))));
        assert!(!is_workbench_ask_only_target(&target(
            None,
            Some("/tmp/project")
        )));
        assert!(!is_workbench_ask_only_target(&target(
            Some("/tmp/project"),
            None
        )));
        let mut with_root_path = target(None, None);
        with_root_path.root_path = Some("/srv/app".into());
        assert!(!is_workbench_ask_only_target(&with_root_path));

        let mut mismatched = target(Some("/tmp/project"), None);
        mismatched.target_id = "other-target".into();
        let err = validate_workbench_target_identity(&mismatched).unwrap_err();
        assert!(err.contains("WORKBENCH_WORKSPACE_INVALID"));
    }

    #[test]
    fn distinguishes_ask_only_and_general_workbench_requests() {
        let base_request = |capability_scope| CreateAgentSessionRequest {
            session_id: "agent-workspace-project-1".into(),
            task_id: "task-1".into(),
            goal: "Run local check and orchestrate hosts".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(target(None, None)),
            permission_mode: Some(super::super::AgentSessionPermissionMode::ScopedAutopilot),
            execution_surface: super::super::AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope,
            subagent: None,
        };

        let ask_request = base_request(Some(super::super::AgentCapabilityScope {
            tool_names: vec!["ask_user_question".into()],
            effects: vec![super::super::AgentSessionEffect::None],
            target_ids: vec![crate::agent_runtime::prompt::WORKBENCH_ASK_TARGET_ID.into()],
        }));
        assert!(is_workbench_ask_only_request(&ask_request));

        let general_request = base_request(None);
        assert!(!is_workbench_ask_only_request(&general_request));
    }

    #[test]
    fn validates_workbench_local_root_and_rejects_sensitive_dirs() {
        let base = std::env::temp_dir().join(format!(
            "shellspan-workbench-root-test-{}",
            uuid::Uuid::new_v4()
        ));
        let home = base.join("home");
        let data_dir = home.join(".shellspan");
        let project = home.join("my-project");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let err_home =
            validate_workbench_local_root(home.to_str().unwrap(), &home, &data_dir).unwrap_err();
        assert!(err_home.contains("WORKBENCH_WORKSPACE_INVALID"));

        let err_data = validate_workbench_local_root(data_dir.to_str().unwrap(), &home, &data_dir)
            .unwrap_err();
        assert!(err_data.contains("WORKBENCH_WORKSPACE_INVALID"));

        let err_missing = validate_workbench_local_root(
            home.join("does-not-exist").to_str().unwrap(),
            &home,
            &data_dir,
        )
        .unwrap_err();
        assert!(err_missing.contains("WORKBENCH_WORKSPACE_INVALID"));

        let ok = validate_workbench_local_root(project.to_str().unwrap(), &home, &data_dir)
            .expect("valid project dir should pass");
        assert_eq!(
            std::path::PathBuf::from(ok),
            std::fs::canonicalize(&project).unwrap()
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn remote_sandbox_rejects_remote_project_outside_workspace_and_clamps_terminal_targets() {
        let policy = crate::remote_sandbox::Policy {
            mode: crate::remote_sandbox::Mode::WorkspaceWrite,
            workspace: "/srv/sandbox".into(),
            strict_l3: None,
            network: None,
        };
        let remote_target = |target_id: &str, session_id: &str, root_path: Option<&str>| {
            super::super::AgentSessionTarget {
                kind: "remote".into(),
                target_id: target_id.into(),
                session_id: session_id.into(),
                label: Some("prod".into()),
                profile_id: Some("prof-1".into()),
                host: Some("10.0.0.1".into()),
                port: Some(22),
                username: Some("ops".into()),
                cwd: None,
                root_path: root_path.map(str::to_owned),
                local_root: None,
                source_root: None,
                remote_sandbox_required: Some(true),
                local_sandbox_required: None,
            }
        };

        let mut outside_project =
            remote_target("project-remote-prof-1", "direct-prof-1", Some("/srv/other"));
        let err = apply_remote_sandbox_root(&mut outside_project, &policy).unwrap_err();
        assert!(err.starts_with("SANDBOX_WORKSPACE_MISMATCH:"));
        assert_eq!(outside_project.root_path.as_deref(), Some("/srv/other"));

        let mut inside_project = remote_target(
            "project-remote-prof-1",
            "direct-prof-1",
            Some("/srv/sandbox/sub"),
        );
        apply_remote_sandbox_root(&mut inside_project, &policy).unwrap();
        assert_eq!(
            inside_project.root_path.as_deref(),
            Some("/srv/sandbox/sub")
        );

        let mut terminal = remote_target("terminal-ssh-1", "ssh-1", Some("/srv/other"));
        apply_remote_sandbox_root(&mut terminal, &policy).unwrap();
        assert_eq!(terminal.root_path.as_deref(), Some("/srv/sandbox"));
    }

    #[test]
    fn direct_remote_target_request_validation_enforces_direct_surface_and_matching_profile() {
        let make_request =
            |target: super::super::AgentSessionTarget,
             surface: super::super::AgentExecutionSurface| {
                CreateAgentSessionRequest {
                    session_id: "agent-workspace-project-1".into(),
                    task_id: "task-1".into(),
                    goal: "Inspect remote project".into(),
                    parent_session_id: None,
                    continued_from_session_id: None,
                    target: Some(target),
                    permission_mode: Some(super::super::AgentSessionPermissionMode::Operator),
                    execution_surface: surface,
                    success_criteria: Vec::new(),
                    capability_scope: None,
                    subagent: None,
                }
            };
        let valid_project = super::super::AgentSessionTarget {
            kind: "remote".into(),
            target_id: "project-remote-prof-1".into(),
            session_id: "direct-prof-1".into(),
            label: Some("for-you".into()),
            profile_id: Some("prof-1".into()),
            host: Some("175.178.66.45".into()),
            port: Some(22),
            username: Some("root".into()),
            cwd: None,
            root_path: Some("/apps/for-you".into()),
            local_root: None,
            source_root: None,
            remote_sandbox_required: None,
            local_sandbox_required: None,
        };
        validate_direct_remote_target_request(&make_request(
            valid_project.clone(),
            super::super::AgentExecutionSurface::Direct,
        ))
        .unwrap();

        let mut valid_profile = valid_project.clone();
        valid_profile.target_id = "profile-prof-1".into();
        validate_direct_remote_target_request(&make_request(
            valid_profile,
            super::super::AgentExecutionSurface::Direct,
        ))
        .unwrap();

        assert!(validate_direct_remote_target_request(&make_request(
            valid_project.clone(),
            super::super::AgentExecutionSurface::BoundTerminal,
        ))
        .unwrap_err()
        .starts_with("WORKBENCH_WORKSPACE_DIRECT_REQUIRED:"));

        let mut mismatched_session = valid_project.clone();
        mismatched_session.session_id = "direct-other".into();
        assert!(validate_direct_remote_target_request(&make_request(
            mismatched_session,
            super::super::AgentExecutionSurface::Direct,
        ))
        .unwrap_err()
        .starts_with("DIRECT_REMOTE_TARGET_INVALID:"));

        let mut missing_profile = valid_project;
        missing_profile.profile_id = None;
        assert!(validate_direct_remote_target_request(&make_request(
            missing_profile,
            super::super::AgentExecutionSurface::Direct,
        ))
        .unwrap_err()
        .starts_with("DIRECT_REMOTE_TARGET_INVALID:"));
    }
}
