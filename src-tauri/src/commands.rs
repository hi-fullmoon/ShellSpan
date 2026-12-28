use super::*;
use crate::connection::terminal_deadline::{self, TerminalStartupMode};
use crate::db::Database;
use crate::directory_request_registry::{
    DirectoryRequestRegistry, DIRECTORY_REQUEST_SUPERSEDED_MESSAGE,
};
use crate::models::{
    AuthMethod, ClosedReasonKind, ConnectionError, ConnectionPreflightRequest,
    ConnectionPreflightResult, CopyLocalPathsRequest, CopyRemotePathRequest,
    CopyRemoteToRemoteRequest, CreateRemoteEntryKind, CreateRemoteEntryRequest, CreateSessionError,
    DeleteRemotePathRequest, DownloadRemotePathsRequest, HostKeyCheckRequest, HostKeyCheckResult,
    JumpHostConfig, KeyCredentialSummary, KnownHostEntry, LocalDirectoryListing, LocalFileEntry,
    LocalFileStatResponse, LocalTerminalProfile, LogFileInfo, ManagedSession,
    OpenRemoteFileRequest, PortForwardStartRequest, PreflightCancellationRegistry, ProfileRow,
    ReadEditableFileResponse, ReadRemoteFileRequest, RemoteConnectionRequest,
    RemoteDirectoryListing, RemoteDirectoryRequest, RemoteEntryOwners, RemoteEntryOwnersRequest,
    RemoteFileKind, RemoteFileReadCancellationRegistry, RemoteFsError, RenameRemotePathRequest,
    SessionCommand, SessionCommandSender, SessionCreateRequest, SessionIdentity, SessionStatus,
    SessionSummary, SessionTerminalKind, SftpBookmarkRow, TransferBatchResult, TrustHostRequest,
    UpdateRemotePermissionsRequest, UploadLocalPathsRequest, WriteFileResponse,
    WriteLocalFileRequest, WriteRemoteFileRequest, REMOTE_FILE_READ_CANCELLED_MESSAGE,
};
use crate::sftp_orphans::{schedule_orphan_cleanup, SftpOrphanContext, SftpOrphanRegistry};
use crate::sftp_pool::{SftpPool, SftpTransferLimiter};
use base64::Engine;
use crossbeam_channel::{after, bounded, never, unbounded, Receiver};
use log::{debug, error, info, warn};
use portable_pty::{native_pty_system, Child, CommandBuilder, PtySize};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::sync::{
    atomic::{AtomicBool, Ordering as AtomicOrdering},
    mpsc, Arc,
};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::terminal_integration::{PreparedLocalShellIntegration, TerminalShellKind};

const LOCAL_OUTPUT_QUEUE_CAPACITY: usize = 32;
const LOCAL_OUTPUT_DRAIN_BUDGET: usize = 64;
const LOCAL_OUTPUT_READY_TIMEOUT: Duration = Duration::from_secs(5);
const LOCAL_STARTUP_OUTPUT_BUFFER_LIMIT_BYTES: usize = 1_000_000;
const LOCAL_READER_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(windows)]
const LOCAL_SHELL_ENVIRONMENT_VARIABLE: &str = "SHELLSPAN_LOCAL_SHELL";
/// Wait for authentication, optional native startup, plain SSH retry, and cleanup.
pub(crate) const SSH_CONNECT_RESULT_WAIT: Duration = terminal_deadline::TERMINAL_CONNECT_TIMEOUT
    .saturating_add(terminal_deadline::NATIVE_SSH_STARTUP_TIMEOUT)
    .saturating_add(terminal_deadline::PLAIN_SSH_FALLBACK_TIMEOUT)
    .saturating_add(Duration::from_secs(1));

/// Independent acceptance observation of the real local reader stream. Broker
/// generation fencing is deliberately not a prerequisite: retired transports
/// may still drain bytes, but those bytes convey no input or Agent authority.
#[cfg(all(
    feature = "native-input-acceptance",
    debug_assertions,
    target_os = "macos",
    target_arch = "aarch64"
))]
struct MacAcceptanceWireObserver {
    enabled: bool,
    failed: bool,
    transport_id: String,
    terminal_id: Option<String>,
    generation: Option<u64>,
    sequence: u64,
    offset: u64,
}

#[cfg(all(
    feature = "native-input-acceptance",
    debug_assertions,
    target_os = "macos",
    target_arch = "aarch64"
))]
impl MacAcceptanceWireObserver {
    fn new(transport_id: String, terminal_id: Option<String>, generation: Option<u64>) -> Self {
        Self {
            enabled: terminal_acceptance_directory().is_ok(),
            failed: false,
            transport_id,
            terminal_id,
            generation,
            sequence: 1,
            offset: 0,
        }
    }

    fn output(&mut self, app: &AppHandle, bytes: &[u8]) {
        if !self.enabled || bytes.is_empty() {
            return;
        }
        let next = self.sequence.checked_add(1);
        let end = self.offset.checked_add(bytes.len() as u64);
        let (Some(next), Some(end)) = (next, end) else {
            self.failed = true;
            return;
        };
        let event = serde_json::json!({
            "transportSessionId": self.transport_id,
            "terminalSessionId": self.terminal_id,
            "terminalGeneration": self.generation,
            "frame": {"protocolVersion":1,"type":"transportRead","sequence":self.sequence,"byteOffset":self.offset,"bytes":bytes},
        });
        if let Err(error) = app.emit("terminal-acceptance-wire-output", event) {
            if !self.failed {
                warn!(
                    "Acceptance transport observation delivery failed session_id={}: {error}",
                    self.transport_id
                );
            }
            self.failed = true;
        }
        self.sequence = next;
        self.offset = end;
    }

    fn finish(&self, app: &AppHandle, worker: serde_json::Value) {
        if !self.enabled {
            return;
        }
        if let Err(error) = app.emit(
            "terminal-acceptance-wire-finalized",
            serde_json::json!({
                "transportSessionId":self.transport_id,
                "terminalSessionId":self.terminal_id,
                "terminalGeneration":self.generation,
                "frameCount":self.sequence-1,"byteCount":self.offset,"nextSequence":self.sequence,
                "deliveryFailed":self.failed,"worker":worker,
                "authority":"observation-only",
            }),
        ) {
            warn!(
                "Acceptance transport finalization delivery failed session_id={}: {error}",
                self.transport_id
            );
        }
    }
}

enum LocalWorkerActivity {
    Command(Result<SessionCommand, crossbeam_channel::RecvError>),
    Output(Result<Vec<u8>, crossbeam_channel::RecvError>),
    OutputStateChanged,
    ChildExited,
    StartupTimeout,
}

fn wait_for_local_worker_activity(
    command_rx: &Receiver<SessionCommand>,
    child_exit_rx: &Receiver<()>,
    output_state_rx: &Receiver<()>,
    output_rx: &Receiver<Vec<u8>>,
    startup_timeout_rx: &Receiver<Instant>,
) -> LocalWorkerActivity {
    crossbeam_channel::select_biased! {
        recv(command_rx) -> command => LocalWorkerActivity::Command(command),
        recv(child_exit_rx) -> _ => LocalWorkerActivity::ChildExited,
        recv(output_state_rx) -> _ => LocalWorkerActivity::OutputStateChanged,
        recv(output_rx) -> output => LocalWorkerActivity::Output(output),
        recv(startup_timeout_rx) -> _ => LocalWorkerActivity::StartupTimeout,
    }
}

#[cfg(test)]
fn collect_local_output_batch(
    first: Vec<u8>,
    output_rx: &Receiver<Vec<u8>>,
    pending_bytes: &mut Vec<u8>,
) -> usize {
    pending_bytes.extend_from_slice(&first);
    let mut chunks = 1;
    for bytes in output_rx
        .try_iter()
        .take(LOCAL_OUTPUT_DRAIN_BUDGET.saturating_sub(1))
    {
        pending_bytes.extend_from_slice(&bytes);
        chunks += 1;
    }
    chunks
}

fn should_release_local_startup_output(
    output_live: bool,
    output_paused: bool,
    output_ready: bool,
    elapsed: Duration,
    buffered_bytes: usize,
) -> bool {
    !output_live
        && !output_paused
        && (output_ready
            || elapsed >= LOCAL_OUTPUT_READY_TIMEOUT
            || buffered_bytes > LOCAL_STARTUP_OUTPUT_BUFFER_LIMIT_BYTES)
}

fn remove_failed_session_registration(state: &SessionManager, session_id: &str) -> Option<String> {
    state.remove(session_id).err()
}

fn terminate_failed_local_child(
    child: &mut (dyn Child + Send + Sync),
    release_pty: impl FnOnce(),
) -> Vec<String> {
    let mut errors = Vec::new();
    if let Err(error) = child.kill() {
        errors.push(format!("failed to kill local shell: {error}"));
    }
    // Closing every PTY handle is a second containment boundary and ensures a
    // child cannot retain an interactive transport if signalling failed.
    release_pty();
    if let Err(error) = child.wait() {
        errors.push(format!("failed to reap local shell: {error}"));
    }
    errors
}

pub(crate) fn attachment_failure_message(primary: &str, cleanup_errors: Vec<String>) -> String {
    if cleanup_errors.is_empty() {
        format!("TERMINAL_BROKER_ATTACH_FAILED: {primary}")
    } else {
        format!(
            "TERMINAL_BROKER_ATTACH_FAILED: {primary}; cleanup: {}",
            cleanup_errors.join("; ")
        )
    }
}

fn rollback_local_broker_attachment_failure(
    state: &SessionManager,
    session_id: &str,
    child: &mut (dyn Child + Send + Sync),
    release_pty: impl FnOnce(),
    error: &str,
) -> String {
    let mut cleanup_errors = remove_failed_session_registration(state, session_id)
        .into_iter()
        .collect::<Vec<_>>();
    cleanup_errors.extend(terminate_failed_local_child(child, release_pty));
    attachment_failure_message(error, cleanup_errors)
}

#[cfg(windows)]
struct WindowsLocalShell {
    configured: Option<String>,
}

#[cfg(windows)]
impl WindowsLocalShell {
    fn from_environment() -> Self {
        Self {
            configured: std::env::var(LOCAL_SHELL_ENVIRONMENT_VARIABLE)
                .or_else(|_| std::env::var("SHELL"))
                .ok(),
        }
    }

    fn fallback(&self) -> String {
        self.fallback_with(crate::terminal_command::windows::select_installed_powershell7)
    }

    fn fallback_with<F>(&self, detect_powershell7: F) -> String
    where
        F: FnOnce() -> Option<std::path::PathBuf>,
    {
        if let Some(configured) = self.configured.as_deref() {
            return configured.to_owned();
        }
        detect_powershell7()
            .and_then(|shell| shell.into_os_string().into_string().ok())
            .unwrap_or_else(|| "powershell.exe".to_owned())
    }

    fn native_candidate(
        &self,
        app: &AppHandle,
        native_requested: bool,
    ) -> Result<
        Option<(std::path::PathBuf, std::path::PathBuf)>,
        crate::terminal_command::windows::WindowsNativePreparationError,
    > {
        use crate::terminal_command::{artifacts, windows};
        use std::path::{Path, PathBuf};

        if !native_requested
            || !cfg!(target_arch = "x86_64")
            || self.configured.as_deref().is_some_and(|shell| {
                TerminalShellKind::detect(shell) != TerminalShellKind::PowerShell7
            })
        {
            return Ok(None);
        }

        let resources = artifacts::resource_root(app)?;
        let shell = match self.configured.as_deref() {
            None => windows::select_powershell7(&resources)?.path,
            Some(shell) if Path::new(shell).file_name() == Some(std::ffi::OsStr::new(shell)) => {
                windows::select_powershell7(&resources)?.path
            }
            Some(shell) => PathBuf::from(shell),
        };
        Ok(Some((shell, resources)))
    }

    fn preview(&self, app: &AppHandle, native_requested: bool) -> String {
        // An explicit selection remains the same even if native preparation fails.
        if self.configured.is_some() || app.path().home_dir().is_err() {
            return self.fallback();
        }
        match self.native_candidate(app, native_requested) {
            Ok(Some((shell, _))) => shell
                .into_os_string()
                .into_string()
                .unwrap_or_else(|_| self.fallback()),
            Ok(None) => self.fallback(),
            Err(error) if error.integration_reason.is_some() => self.fallback_with(|| None),
            Err(_) => self.fallback(),
        }
    }
}

#[cfg(windows)]
fn prepare_windows_local_shell(
    app: &AppHandle,
    native_requested: bool,
    session_id: &str,
) -> (
    String,
    Option<crate::terminal_command::windows::PreparedNativePowerShell>,
    Option<String>,
) {
    use crate::terminal_command::windows;

    let selection = WindowsLocalShell::from_environment();
    let prepared = selection
        .native_candidate(app, native_requested)
        .and_then(|candidate| {
            let Some((shell, resources)) = candidate else {
                return Ok(None);
            };
            let executable = shell
                .to_str()
                .ok_or("TERMINAL_NATIVE_PATH_INVALID")?
                .to_owned();
            let home = app
                .path()
                .home_dir()
                .map_err(|_| "TERMINAL_NATIVE_STARTUP_UNAVAILABLE")?;
            let native = windows::PreparedNativePowerShell::prepare_detailed(
                &shell,
                &resources,
                &crate::shellspan_data_dir(&home),
            )?;
            Ok(Some((executable, native)))
        });
    match prepared {
        Ok(Some((executable, native))) => (executable, Some(native), None),
        Ok(None) => (selection.fallback(), None, None),
        Err(error) => {
            let reason = error.code;
            let code = if reason.starts_with("TERMINAL_NATIVE_")
                && reason.len() <= 128
                && reason
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
            {
                reason.as_str()
            } else {
                "TERMINAL_NATIVE_PREPARATION_FAILED"
            };
            warn!("Native Windows input preparation rejected session_id={session_id} code={code}");
            let fallback = if error.integration_reason.is_some() {
                selection.fallback_with(|| None)
            } else {
                selection.fallback()
            };
            (fallback, None, error.integration_reason)
        }
    }
}

pub(crate) fn emit_terminal_integration_state(app: &AppHandle, session_id: &str) {
    if let Err(error) = publish_terminal_integration_state(app, session_id) {
        warn!("Failed to publish terminal integration state session_id={session_id}: {error}");
    }
}

fn visible_command_integration_presentation(
    state: crate::terminal_broker::TerminalIntegrationState,
    reason: Option<&str>,
    transport_kind: crate::terminal_broker::TerminalTransportKind,
    terminal_execute_enabled: bool,
    remote_bound_terminal_enabled: bool,
) -> (
    crate::terminal_broker::TerminalIntegrationState,
    Option<String>,
) {
    let remote_rollout_missing = transport_kind
        == crate::terminal_broker::TerminalTransportKind::SshPty
        && !remote_bound_terminal_enabled;
    if state == crate::terminal_broker::TerminalIntegrationState::Ready
        && (!terminal_execute_enabled || remote_rollout_missing)
    {
        return (
            crate::terminal_broker::TerminalIntegrationState::Unavailable,
            Some(if remote_rollout_missing {
                "remoteBoundTerminalDisabled".to_string()
            } else {
                "terminalExecuteDisabled".to_string()
            }),
        );
    }

    (
        if state == crate::terminal_broker::TerminalIntegrationState::Degraded {
            crate::terminal_broker::TerminalIntegrationState::Unavailable
        } else {
            state
        },
        reason.map(str::to_string),
    )
}

pub(crate) fn publish_terminal_integration_state(
    app: &AppHandle,
    session_id: &str,
) -> Result<(), String> {
    let runtime = app
        .try_state::<crate::agent_runtime::AgentRuntime>()
        .ok_or_else(|| "terminal integration runtime is unavailable".to_string())?;
    let snapshot = runtime.terminal_broker_snapshot(Some(session_id))?;
    let session = snapshot
        .session
        .ok_or_else(|| "terminal broker session is unavailable".to_string())?;
    let (state, reason) = visible_command_integration_presentation(
        session.integration_state,
        session.integration_reason.as_deref(),
        session.transport_kind,
        snapshot.terminal_execute_rollout.enabled,
        snapshot.remote_bound_terminal_rollout.enabled,
    );
    let event = crate::terminal_broker::TerminalIntegrationStateEvent {
        input_observation: Some(session.input_observation),
        session_id: session_id.to_string(),
        terminal_session_id: session.terminal_session_id,
        terminal_generation: session.terminal_generation,
        integration_state_revision: session.integration_state_revision,
        state,
        prompt_ready: session.prompt_ready,
        prompt_ready_revision: session.prompt_ready_revision,
        current_directory: session.current_directory,
        shell: session.integration_shell,
        reason,
    };
    app.emit(
        crate::terminal_broker::TERMINAL_INTEGRATION_STATE_EVENT,
        event,
    )
    .map_err(|error| format!("failed to emit terminal integration state: {error}"))?;
    for event in runtime
        .terminal_broker()
        .take_display_command_events(session_id)?
    {
        app.emit(
            crate::terminal_broker::TERMINAL_COMMAND_LIFECYCLE_EVENT,
            event,
        )
        .map_err(|error| format!("failed to emit terminal command lifecycle: {error}"))?;
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeyCredentialRequest {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) kind: crate::models::KeyCredentialKind,
    pub(crate) private_key: Option<String>,
    pub(crate) public_key: Option<String>,
    #[serde(default)]
    pub(crate) key_type: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeyCredentialResponse {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) kind: crate::models::KeyCredentialKind,
    pub(crate) private_key: Option<String>,
    pub(crate) public_key: Option<String>,
    pub(crate) key_type: String,
    pub(crate) updated_at: i64,
}

#[tauri::command]
pub(crate) async fn get_system_openssh_status() -> Result<crate::models::SystemOpenSshStatus, String>
{
    tauri::async_runtime::spawn_blocking(crate::system_ssh::system_openssh_status)
        .await
        .map_err(|error| format!("failed to probe system OpenSSH: {error}"))
}

#[tauri::command]
pub(crate) async fn get_remote_helper_status(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut connection: RemoteConnectionRequest,
) -> Result<crate::models::RemoteHelperStatus, String> {
    if connection.transport_mode == crate::models::SshTransportMode::Builtin {
        resolve_keychain_key_for_remote(credentials.inner(), &mut connection)?;
    }
    let known_hosts = crate::known_hosts::known_hosts_path(&app)?;
    let resource_dir = app.path().resource_dir().ok();
    tauri::async_runtime::spawn_blocking(move || {
        crate::remote_helper::probe_remote_helper_status(
            &connection,
            &known_hosts,
            resource_dir.as_deref(),
        )
    })
    .await
    .map_err(|error| format!("failed to probe remote helper status: {error}"))
}

#[tauri::command]
pub(crate) async fn deploy_remote_helper(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    helpers: State<'_, crate::remote_helper::RemoteHelperManager>,
    mut connection: RemoteConnectionRequest,
) -> Result<crate::models::RemoteHelperStatus, String> {
    if connection.transport_mode == crate::models::SshTransportMode::Builtin {
        resolve_keychain_key_for_remote(credentials.inner(), &mut connection)?;
    }
    connection.remote_helper_mode = crate::models::RemoteHelperMode::Enabled;
    let known_hosts = crate::known_hosts::known_hosts_path(&app)?;
    let resource_dir = app.path().resource_dir().ok();
    let helpers = helpers.inner().clone();
    let app_for_events = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        helpers.close_for_connection(&connection);
        let status = crate::remote_helper::deploy_remote_helper(
            &connection,
            &known_hosts,
            resource_dir.as_deref(),
        )?;
        if let Ok(client) =
            helpers.ensure_connected(&connection, &known_hosts, resource_dir.as_deref(), false)
        {
            attach_helper_port_listener(&app_for_events, &connection, &client);
        }
        Ok(status)
    })
    .await
    .map_err(|error| format!("failed to deploy remote helper: {error}"))?
}

#[tauri::command]
pub(crate) async fn uninstall_remote_helper(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    helpers: State<'_, crate::remote_helper::RemoteHelperManager>,
    mut connection: RemoteConnectionRequest,
) -> Result<crate::models::RemoteHelperStatus, String> {
    if connection.transport_mode == crate::models::SshTransportMode::Builtin {
        resolve_keychain_key_for_remote(credentials.inner(), &mut connection)?;
    }
    let known_hosts = crate::known_hosts::known_hosts_path(&app)?;
    let helpers = helpers.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        helpers.close_for_connection(&connection);
        crate::remote_helper::uninstall_remote_helper(&connection, &known_hosts)
    })
    .await
    .map_err(|error| format!("failed to uninstall remote helper: {error}"))?
}

pub(crate) fn attach_helper_port_listener(
    app: &AppHandle,
    connection: &RemoteConnectionRequest,
    client: &std::sync::Arc<crate::remote_helper::client::RemoteHelperClient>,
) {
    let event_app = app.clone();
    let connection_key = crate::remote_helper::helper_connection_key(connection);
    let host = connection.host.clone();
    let openssh_alias = connection.openssh_alias.clone();
    let port = connection.port;
    let username = connection.username.clone();
    client.set_port_event_handler(std::sync::Arc::new(move |ports| {
        let payload = crate::models::RemoteHelperPortsEvent {
            connection_key: connection_key.clone(),
            host: host.clone(),
            openssh_alias: openssh_alias.clone(),
            port,
            username: username.clone(),
            ports,
        };
        let _ = event_app.emit("remote-helper-ports", payload);
    }));
    let _ = client.subscribe_ports(2000);
}

fn spawn_helper_port_listener_if_ready(app: AppHandle, connection: RemoteConnectionRequest) {
    if connection.remote_helper_mode != crate::models::RemoteHelperMode::Enabled {
        return;
    }
    thread::spawn(move || {
        let Ok(known_hosts) = crate::known_hosts::known_hosts_path(&app) else {
            return;
        };
        let resource_dir = app.path().resource_dir().ok();
        if let Ok(client) = crate::remote_helper::RemoteHelperManager::global().ensure_connected(
            &connection,
            &known_hosts,
            resource_dir.as_deref(),
            false,
        ) {
            attach_helper_port_listener(&app, &connection, &client);
        }
    });
}

#[tauri::command]
pub(crate) async fn create_session(
    app: AppHandle,
    webview: tauri::Webview,
    state: State<'_, SessionManager>,
    pool: State<'_, SftpPool>,
    credentials: State<'_, crate::keychain::CredentialManager>,
    control_masters: State<'_, crate::system_ssh::ControlMasterManager>,
    request: SessionCreateRequest,
    connection_started: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<SessionSummary, CreateSessionError> {
    create_remote_terminal_session(
        app,
        state.inner(),
        pool.inner(),
        credentials.inner(),
        control_masters.inner(),
        request,
        connection_started.map(|id| id.channel_on(webview)),
    )
    .await
}

async fn create_remote_terminal_session(
    app: AppHandle,
    state: &SessionManager,
    pool: &SftpPool,
    credentials: &crate::keychain::CredentialManager,
    control_masters: &crate::system_ssh::ControlMasterManager,
    mut request: SessionCreateRequest,
    connection_started: Option<tauri::ipc::Channel<String>>,
) -> Result<SessionSummary, CreateSessionError> {
    if request.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        let state = state.clone();
        let control_masters = control_masters.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            create_system_openssh_session_blocking(
                app,
                &state,
                &control_masters,
                request,
                connection_started,
            )
        })
        .await
        .map_err(|_| CreateSessionError::Other {
            message: "system OpenSSH terminal worker failed".to_string(),
        })?;
    }

    validate_connection_fields(&request.host, &request.username).map_err(|message| {
        error!("SSH session validation failed: {message}");
        CreateSessionError::Other { message }
    })?;
    crate::session::initial_directory_input(request.initial_directory.as_deref())
        .map_err(|message| CreateSessionError::Other { message })?;

    if let Err(message) = resolve_keychain_key_for_session(credentials, &mut request) {
        error!("Failed to resolve keychain key: {message}");
        return Err(CreateSessionError::Other { message });
    }

    let terminal_broker_enabled = app
        .try_state::<crate::agent_runtime::AgentRuntime>()
        .ok_or_else(|| CreateSessionError::Other {
            message: "terminal broker runtime is unavailable".into(),
        })?
        .terminal_broker_snapshot(None)
        .map_err(|message| CreateSessionError::Other { message })?
        .rollout
        .enabled;

    info!(
        "Creating SSH session {}",
        summarize_session_request(&request)
    );

    let session_id = Uuid::new_v4().to_string();

    // The host key is verified once, inside the session's own SSH handshake
    // (open_authenticated_session), so there is no separate pre-check
    // connection here: an extra handshake per session would double the
    // connect cost. Host-key failures still come back as typed
    // CreateSessionError variants via the connection result channel below.
    let mut summary = SessionSummary {
        session_id: session_id.clone(),
        title: request.name.clone(),
        host: request.host.clone(),
        port: request.port,
        username: request.username.clone(),
        terminal_session_id: None,
        terminal_generation: None,
        pty_info: crate::models::SessionPtyInfo::ssh(),
    };

    let (tx, rx) = mpsc::channel::<SessionCommand>();
    let (connection_result_tx, connection_result_rx) =
        mpsc::channel::<Result<(), CreateSessionError>>();
    let (waker, wake_source) = session_wake_pair().map_err(|error| {
        error!("Failed to create session wake channel session_id={session_id}: {error}");
        CreateSessionError::Other {
            message: format!("failed to create session wake channel: {error}"),
        }
    })?;
    let output_ready = Arc::new(AtomicBool::new(false));
    let output_paused = Arc::new(AtomicBool::new(false));
    let managed = ManagedSession {
        sender: SessionCommandSender::Standard(tx),
        waker: Some(waker),
        output_state_sender: None,
        status: StatusEvent {
            session_id: session_id.clone(),
            status: SessionStatus::Connecting,
            message: Some("connecting".to_string()),
        },
        // The shell can emit its first prompt immediately after the
        // handshake. Hold it until the replacement controller has attached
        // all event listeners.
        output_ready: output_ready.clone(),
        output_paused: output_paused.clone(),
        terminal_kind: SessionTerminalKind::Remote,
        identity: SessionIdentity {
            title: summary.title.clone(),
            host: summary.host.clone(),
            port: summary.port,
            username: summary.username.clone(),
        },
    };
    state
        .insert_ssh(session_id.clone(), managed, request.jump_host.as_ref())
        .map_err(|message| {
            error!("Failed to register SSH session session_id={session_id}: {message}");
            CreateSessionError::Other { message }
        })?;

    // Give the caller the registered transport ID before network startup so
    // closing it cancels the same worker even while libssh2 is blocked.
    if let Some(started) = connection_started {
        if let Err(error) = started.send(session_id.clone()) {
            let _ = state.close(&session_id);
            return Err(CreateSessionError::Other {
                message: format!("failed to publish SSH connection handle: {error}"),
            });
        }
    }

    info!(
        "Created SSH session session_id={} title={} host={} port={} username={}",
        session_id, summary.title, summary.host, summary.port, summary.username
    );
    let connection_request = remote_connection_request_from_session(&request);
    let helper_connection = (request.remote_helper_mode
        == crate::models::RemoteHelperMode::Enabled)
        .then(|| connection_request.clone());
    let interactive = request.auth_method == AuthMethod::KeyboardInteractive
        || request
            .jump_host
            .as_ref()
            .is_some_and(|jump| jump.auth_method == AuthMethod::KeyboardInteractive);
    let connect_budget = if interactive {
        crate::connection::interactive_auth::CONNECTION_TIMEOUT
    } else {
        terminal_deadline::TERMINAL_CONNECT_TIMEOUT
    };
    let result_budget = SSH_CONNECT_RESULT_WAIT
        + connect_budget.saturating_sub(terminal_deadline::TERMINAL_CONNECT_TIMEOUT);
    spawn_ssh_thread(
        app.clone(),
        session_id.clone(),
        request,
        rx,
        wake_source,
        output_ready,
        output_paused,
        pool.clone(),
        connection_request,
        Some(connection_result_tx),
        Instant::now() + connect_budget,
    );

    let connection_result = match tauri::async_runtime::spawn_blocking(move || {
        connection_result_rx.recv_timeout(result_budget)
    })
    .await
    {
        Ok(Ok(result)) => result,
        Ok(Err(_timeout)) => {
            let cleanup_error = state.close(&session_id).err();
            return Err(CreateSessionError::Other {
                message: attachment_failure_message(
                    "timed out before SSH broker attachment completed",
                    cleanup_error.into_iter().collect(),
                ),
            });
        }
        Err(_) => {
            let cleanup_error = state.close(&session_id).err();
            return Err(CreateSessionError::Other {
                message: attachment_failure_message(
                    "SSH broker attachment waiter was cancelled",
                    cleanup_error.into_iter().collect(),
                ),
            });
        }
    };

    match connection_result {
        Ok(()) => {
            let Some(runtime) = app.try_state::<crate::agent_runtime::AgentRuntime>() else {
                let cleanup_error = state.close(&session_id).err();
                return Err(CreateSessionError::Other {
                    message: attachment_failure_message(
                        "terminal broker runtime is unavailable",
                        cleanup_error.into_iter().collect(),
                    ),
                });
            };
            match runtime.terminal_broker_attachment(&session_id) {
                Ok(Some(attachment)) => {
                    summary.terminal_session_id = Some(attachment.terminal_session_id);
                    summary.terminal_generation = Some(attachment.terminal_generation);
                }
                Ok(None) if !terminal_broker_enabled => {}
                Ok(None) => {
                    let cleanup_error = state.close(&session_id).err();
                    return Err(CreateSessionError::Other {
                        message: attachment_failure_message(
                            "SSH transport connected without a required broker attachment",
                            cleanup_error.into_iter().collect(),
                        ),
                    });
                }
                Err(error) => {
                    let cleanup_error = state.close(&session_id).err();
                    return Err(CreateSessionError::Other {
                        message: attachment_failure_message(
                            &error,
                            cleanup_error.into_iter().collect(),
                        ),
                    });
                }
            }
            match runtime.terminal_broker_snapshot(Some(&session_id)) {
                Ok(snapshot) => {
                    if let Some(session) = snapshot.session {
                        summary.pty_info.input_mode = Some(session.input_mode);
                        summary.pty_info.native_display_binding = session.native_display_binding;
                    }
                }
                Err(error) => {
                    let cleanup_error = state.close(&session_id).err();
                    return Err(CreateSessionError::Other {
                        message: attachment_failure_message(
                            &error,
                            cleanup_error.into_iter().collect(),
                        ),
                    });
                }
            }
            if let Some(helper_conn) = helper_connection {
                spawn_helper_port_listener_if_ready(app.clone(), helper_conn);
            }
            Ok(summary)
        }
        Err(create_error) => {
            error!("SSH session connection failed session_id={session_id}: {create_error:?}");
            // The frontend never receives this session id and will not call
            // close_session, so drop the registry entry here to avoid leaking
            // it. The worker thread has already sent its result; its later
            // emit_status calls tolerate the missing entry (set_status error
            // is ignored in emit_status).
            let _ = remove_failed_session_registration(state, &session_id);
            Err(create_error)
        }
    }
}

fn create_system_openssh_session_blocking(
    app: AppHandle,
    state: &SessionManager,
    control_masters: &crate::system_ssh::ControlMasterManager,
    request: SessionCreateRequest,
    connection_started: Option<tauri::ipc::Channel<String>>,
) -> Result<SessionSummary, CreateSessionError> {
    let target = crate::system_ssh::args::SystemSshTarget::from_session_request(&request)
        .map_err(|message| CreateSessionError::Other { message })?;
    let binary = crate::system_ssh::binary::discover_system_ssh().ok_or_else(|| {
        CreateSessionError::Other {
            message: "System OpenSSH client (`ssh`) was not found on this machine".to_string(),
        }
    })?;
    let control_socket = control_masters.socket_path_for(&binary.path, &target);
    let persistent_command = if request.persistent_session {
        let name = request
            .persistent_session_name
            .clone()
            .unwrap_or_else(|| format!("ss-{}", &Uuid::new_v4().simple().to_string()[..16]));
        Some(
            crate::persistent_session::build_persistent_session_command(
                &name,
                request.initial_directory.as_deref(),
                request.remote_helper_mode == crate::models::RemoteHelperMode::Enabled,
            )
            .map_err(|message| CreateSessionError::Other { message })?,
        )
    } else {
        None
    };
    let mut args = crate::system_ssh::args::build_ssh_args(
        &target,
        crate::system_ssh::args::SystemSshCommandKind::InteractiveTerminal,
        control_socket.as_deref(),
        if persistent_command.is_some() {
            None
        } else {
            request.initial_directory.as_deref()
        },
    )
    .map_err(|message| CreateSessionError::Other { message })?;
    if let Some(cmd) = persistent_command {
        args.push(std::ffi::OsString::from(cmd));
    }

    let terminal_broker_enabled = app
        .try_state::<crate::agent_runtime::AgentRuntime>()
        .ok_or_else(|| CreateSessionError::Other {
            message: "terminal broker runtime is unavailable".into(),
        })?
        .terminal_broker_snapshot(None)
        .map_err(|message| CreateSessionError::Other { message })?
        .rollout
        .enabled;

    let session_id = Uuid::new_v4().to_string();
    let display_host = request
        .openssh_alias
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&request.host)
        .to_string();
    let mut summary = SessionSummary {
        session_id: session_id.clone(),
        title: request.name.clone(),
        host: display_host,
        port: request.port,
        username: request.username.clone(),
        terminal_session_id: None,
        terminal_generation: None,
        pty_info: crate::models::SessionPtyInfo::ssh(),
    };

    let cols = u16::try_from(request.terminal_cols.clamp(1, u32::from(u16::MAX))).unwrap_or(80);
    let rows = u16::try_from(request.terminal_rows.clamp(1, u32::from(u16::MAX))).unwrap_or(24);
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| CreateSessionError::Other {
            message: format!("failed to allocate PTY for system OpenSSH: {error}"),
        })?;

    let mut command = CommandBuilder::new(&binary.path);
    configure_local_terminal_environment(&mut command);
    for arg in &args {
        command.arg(arg);
    }

    let writer = crate::local_terminal_input::take_writer(
        pair.master.as_ref(),
        TerminalShellKind::Unsupported,
    )
    .map_err(|error| CreateSessionError::Other {
        message: format!("failed to open system OpenSSH PTY writer: {error}"),
    })?;
    let mut child =
        pair.slave
            .spawn_command(command)
            .map_err(|error| CreateSessionError::Other {
                message: format!("failed to start system OpenSSH process: {error}"),
            })?;
    drop(pair.slave);
    let mut reader = match pair.master.try_clone_reader() {
        Ok(reader) => reader,
        Err(error) => {
            let master = pair.master;
            let cleanup_errors = terminate_failed_local_child(child.as_mut(), move || {
                drop(writer);
                drop(master);
            });
            return Err(CreateSessionError::Other {
                message: attachment_failure_message(
                    &format!("failed to read system OpenSSH PTY: {error}"),
                    cleanup_errors,
                ),
            });
        }
    };
    let master = pair.master;
    let (tx, rx) = unbounded::<SessionCommand>();
    let (output_state_tx, output_state_rx) = bounded::<()>(1);
    let output_ready = Arc::new(AtomicBool::new(false));
    let output_paused = Arc::new(AtomicBool::new(false));
    let worker_shutdown = match state.insert_with_shutdown(
        session_id.clone(),
        ManagedSession {
            sender: SessionCommandSender::Event(tx),
            waker: None,
            output_state_sender: Some(output_state_tx),
            status: StatusEvent {
                session_id: session_id.clone(),
                status: SessionStatus::Connected,
                message: Some("system OpenSSH connected".to_string()),
            },
            output_ready: output_ready.clone(),
            output_paused: output_paused.clone(),
            terminal_kind: SessionTerminalKind::Remote,
            identity: SessionIdentity {
                title: summary.title.clone(),
                host: summary.host.clone(),
                port: summary.port,
                username: summary.username.clone(),
            },
        },
    ) {
        Ok(sender) => sender,
        Err(message) => {
            let cleanup_errors = terminate_failed_local_child(child.as_mut(), move || {
                drop(writer);
                drop(master);
                drop(reader);
            });
            return Err(CreateSessionError::Other {
                message: attachment_failure_message(&message, cleanup_errors),
            });
        }
    };

    if let Some(started) = connection_started {
        if let Err(error) = started.send(session_id.clone()) {
            let cleanup_errors = terminate_failed_local_child(child.as_mut(), move || {
                drop(writer);
                drop(master);
                drop(reader);
            });
            let _ = remove_failed_session_registration(state, &session_id);
            return Err(CreateSessionError::Other {
                message: attachment_failure_message(
                    &format!("failed to publish system OpenSSH handle: {error}"),
                    cleanup_errors,
                ),
            });
        }
    }

    let broker_attachment = app
        .try_state::<crate::agent_runtime::AgentRuntime>()
        .ok_or_else(|| "terminal broker runtime is unavailable".to_string())
        .and_then(|runtime| {
            runtime.attach_native_terminal_transport(
                &session_id,
                request.replaces_session_id.as_deref(),
                summary.pty_info.transport_kind,
                crate::terminal_broker::TerminalGeometry::new(u32::from(cols), u32::from(rows)),
                crate::terminal_command::protocol::InputMode::Raw,
            )
        });
    match broker_attachment {
        Ok(Some(attachment)) => {
            summary.terminal_session_id = Some(attachment.terminal_session_id);
            summary.terminal_generation = Some(attachment.terminal_generation);
            summary.pty_info.input_mode = Some(crate::terminal_command::protocol::InputMode::Raw);
        }
        Ok(None) if !terminal_broker_enabled => {}
        Ok(None) => {
            return Err(CreateSessionError::Other {
                message: rollback_local_broker_attachment_failure(
                    state,
                    &session_id,
                    child.as_mut(),
                    move || {
                        drop(writer);
                        drop(master);
                        drop(reader);
                    },
                    "system OpenSSH transport connected without a required broker attachment",
                ),
            });
        }
        Err(error) => {
            return Err(CreateSessionError::Other {
                message: rollback_local_broker_attachment_failure(
                    state,
                    &session_id,
                    child.as_mut(),
                    move || {
                        drop(writer);
                        drop(master);
                        drop(reader);
                    },
                    &error,
                ),
            });
        }
    }

    let worker_id = session_id.clone();
    let worker_output_ready = output_ready;
    let worker_output_paused = output_paused;
    let worker_identity = SessionIdentity {
        title: summary.title.clone(),
        host: summary.host.clone(),
        port: summary.port,
        username: summary.username.clone(),
    };
    let control_masters_for_exit = control_masters.clone();
    let binary_for_exit = binary.path.clone();
    let target_for_exit = target.clone();
    let socket_for_exit = control_socket.clone();
    let app_for_helper = app.clone();

    thread::spawn(move || {
        let mut input_pump = {
            let event_app = app.clone();
            let event_id = worker_id.clone();
            crate::local_terminal_input::LocalInputPump::spawn(
                writer,
                master,
                #[cfg(any(unix, windows))]
                None,
                worker_id.clone(),
                move || {
                    if let Some(runtime) =
                        event_app.try_state::<crate::agent_runtime::AgentRuntime>()
                    {
                        let _ = runtime.native_terminal_control_closed(&event_id);
                    }
                    emit_terminal_integration_state(&event_app, &event_id);
                },
            )
        };
        let (output_tx, output_rx) = bounded::<Vec<u8>>(LOCAL_OUTPUT_QUEUE_CAPACITY);
        let (child_exit_tx, child_exit_rx) = bounded::<Option<u32>>(1);
        #[cfg(unix)]
        let child_pid = child.process_id();
        let mut child_killer = child.clone_killer();
        let child_handle = thread::spawn(move || {
            let exit_code = child.wait().ok().map(|status| status.exit_code());
            let _ = child_exit_tx.send(exit_code);
        });
        let reader_id = worker_id.clone();
        let reader_handle = thread::spawn(move || {
            let mut buffer = [0_u8; 8192];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Err(error) => {
                        warn!("System OpenSSH reader failed session_id={reader_id}: {error}");
                        break;
                    }
                    Ok(count) => {
                        if output_tx.send(buffer[..count].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let _ = emit_status(
            &app,
            &worker_id,
            SessionStatus::Connected,
            Some("system OpenSSH connected".to_string()),
        );
        let mut buffered_output: Vec<String> = Vec::new();
        let mut buffered_bytes = 0_usize;
        let output_wait_started = Instant::now();
        let mut output_live = false;
        let mut closed_by_user = false;
        let mut controller_dropped = false;
        let mut child_exit_code: Option<Option<u32>> = None;
        let mut reader_closed = false;
        let mut pending_bytes: Vec<u8> = Vec::new();
        let mut pending_output = String::new();
        let never_output: Receiver<Vec<u8>> = never();
        let never_timeout: Receiver<Instant> = never();
        let startup_timeout = after(LOCAL_OUTPUT_READY_TIMEOUT);

        loop {
            let output_paused = worker_output_paused.load(AtomicOrdering::Relaxed);
            if should_release_local_startup_output(
                output_live,
                output_paused,
                worker_output_ready.load(AtomicOrdering::Relaxed),
                output_wait_started.elapsed(),
                buffered_bytes,
            ) {
                output_live = true;
                for chunk in buffered_output.drain(..) {
                    let _ = emit_data(&app, &worker_id, chunk);
                }
            }

            let selectable_output = if output_paused || reader_closed {
                &never_output
            } else {
                &output_rx
            };
            let selectable_startup_timeout = if !output_live && !output_paused {
                &startup_timeout
            } else {
                &never_timeout
            };
            crossbeam_channel::select_biased! {
                recv(rx) -> command => match command {
                    Ok(cmd @ (SessionCommand::Write(_)
                        | SessionCommand::WriteBytes(_)
                        | SessionCommand::NativeControl(_)
                        | SessionCommand::Resize { .. })) => {
                        if let Err(error) = input_pump.send(cmd) {
                            warn!("System OpenSSH input unavailable session_id={worker_id}: {error}");
                        }
                    }
                    #[cfg(any(windows, test))]
                    Ok(SessionCommand::StartupReady) => {}
                    Ok(SessionCommand::Close) => {
                        closed_by_user = true;
                        worker_output_paused.store(false, AtomicOrdering::Relaxed);
                        let _ = child_killer.kill();
                        break;
                    }
                    Err(_) => {
                        controller_dropped = true;
                        worker_output_paused.store(false, AtomicOrdering::Relaxed);
                        let _ = child_killer.kill();
                        break;
                    }
                },
                recv(child_exit_rx) -> exit => {
                    child_exit_code = Some(exit.ok().flatten());
                    break;
                },
                recv(output_state_rx) -> _ => {},
                recv(selectable_output) -> output => match output {
                    Ok(bytes) => {
                        observe_terminal_raw_output(&app, &worker_id, &bytes);
                        pending_bytes.extend_from_slice(&bytes);
                        for extra in output_rx
                            .try_iter()
                            .take(LOCAL_OUTPUT_DRAIN_BUDGET.saturating_sub(1))
                        {
                            observe_terminal_raw_output(&app, &worker_id, &extra);
                            pending_bytes.extend_from_slice(&extra);
                        }
                        drain_decoded_output(&mut pending_bytes, &mut pending_output);
                        if !pending_output.is_empty() {
                            if output_live {
                                let _ = emit_data(&app, &worker_id, std::mem::take(&mut pending_output));
                            } else {
                                buffered_bytes += pending_output.len();
                                buffered_output.push(std::mem::take(&mut pending_output));
                            }
                        }
                    }
                    Err(_) => reader_closed = true,
                },
                recv(selectable_startup_timeout) -> _ => {},
            }
        }

        worker_output_paused.store(false, AtomicOrdering::Relaxed);
        input_pump.stop();
        let mut input_closed = false;
        let shutdown_timeout = after(LOCAL_READER_SHUTDOWN_TIMEOUT);
        while !reader_closed || child_exit_code.is_none() || !input_closed {
            let selectable_output = if reader_closed {
                &never_output
            } else {
                &output_rx
            };
            let never_child: Receiver<Option<u32>> = never();
            let selectable_child = if child_exit_code.is_some() {
                &never_child
            } else {
                &child_exit_rx
            };
            let never_input: Receiver<()> = never();
            let selectable_input = if input_closed {
                &never_input
            } else {
                input_pump.finished()
            };
            crossbeam_channel::select_biased! {
                recv(shutdown_timeout) -> _ => {
                    #[cfg(unix)]
                    if child_exit_code.is_none() || !reader_closed {
                        if let Some(pid) = child_pid {
                            let pgid = pid as libc::pid_t;
                            if pgid > 0 {
                                let _ = unsafe { libc::kill(-pgid, libc::SIGKILL) };
                            }
                        }
                    }
                    break;
                },
                recv(selectable_output) -> output => match output {
                    Ok(bytes) => {
                        observe_terminal_raw_output(&app, &worker_id, &bytes);
                        pending_bytes.extend_from_slice(&bytes);
                    }
                    Err(_) => reader_closed = true,
                },
                recv(selectable_child) -> exit => {
                    child_exit_code = Some(exit.ok().flatten());
                },
                recv(selectable_input) -> _ => input_closed = true,
            }
        }
        if input_closed {
            let _ = input_pump.join_finished();
        }
        if reader_closed {
            let _ = reader_handle.join();
        }
        if child_exit_code.is_some() {
            let _ = child_handle.join();
        }
        while let Ok(bytes) = output_rx.try_recv() {
            observe_terminal_raw_output(&app, &worker_id, &bytes);
            pending_bytes.extend_from_slice(&bytes);
        }
        drain_decoded_output(&mut pending_bytes, &mut pending_output);
        if !pending_output.is_empty() {
            buffered_output.push(std::mem::take(&mut pending_output));
        }
        if output_live || worker_output_ready.load(AtomicOrdering::Relaxed) {
            for chunk in buffered_output.drain(..) {
                let _ = emit_data(&app, &worker_id, chunk);
            }
            flush_pending_output(&app, &worker_id, &mut pending_bytes, &mut pending_output);
        }

        let raw_exit_code = child_exit_code.flatten();
        // OpenSSH exits 255 on transport errors (dropped TCP / broken pipe).
        let retryable = !closed_by_user && !controller_dropped && raw_exit_code == Some(255);
        if retryable {
            if let Some(socket_path) = socket_for_exit.as_deref() {
                if !control_masters_for_exit.is_master_alive(
                    &binary_for_exit,
                    &target_for_exit,
                    socket_path,
                ) {
                    control_masters_for_exit.close_master(
                        &binary_for_exit,
                        &target_for_exit,
                        socket_path,
                    );
                }
            }
        }
        let reason = if closed_by_user {
            "system OpenSSH session closed"
        } else if retryable {
            "ssh transport disconnected (system OpenSSH exited with status 255)"
        } else {
            "system OpenSSH session exited"
        };
        let _ = emit_status(
            &app,
            &worker_id,
            SessionStatus::Disconnected,
            Some(reason.to_string()),
        );
        let _ = emit_closed(
            &app,
            &worker_id,
            Some(worker_identity),
            Some(reason.to_string()),
            if closed_by_user {
                ClosedReasonKind::LocalClose
            } else {
                ClosedReasonKind::RemoteExit
            },
            retryable,
        );
        let _ = worker_shutdown.send(());
    });

    if request.remote_helper_mode == crate::models::RemoteHelperMode::Enabled {
        spawn_helper_port_listener_if_ready(
            app_for_helper,
            remote_connection_request_from_session(&request),
        );
    }
    info!(
        "Created system OpenSSH session session_id={} host={} binary={}",
        session_id,
        summary.host,
        binary.path.display()
    );
    Ok(summary)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalTerminalOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    default_shell_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_shell_kind: Option<TerminalShellKind>,
    supports_shell_span_bash: bool,
}

#[tauri::command]
pub(crate) async fn get_local_terminal_options(
    app: AppHandle,
) -> Result<LocalTerminalOptions, String> {
    #[cfg(not(windows))]
    let default_shell_path = Some(default_unix_local_shell(std::env::var("SHELL").ok()));
    #[cfg(windows)]
    let (default_shell_path, default_shell_kind) = {
        let (_, shell_integration_enabled) = local_terminal_rollouts(&app)?;
        let shell = tauri::async_runtime::spawn_blocking(move || {
            WindowsLocalShell::from_environment().preview(&app, shell_integration_enabled)
        })
        .await
        .map_err(|_| "local terminal worker failed".to_string())?;
        let kind = match TerminalShellKind::detect(&shell) {
            kind @ (TerminalShellKind::PowerShell7 | TerminalShellKind::WindowsPowerShell) => {
                Some(kind)
            }
            _ => None,
        };
        (Some(shell), kind)
    };
    #[cfg(not(windows))]
    let default_shell_kind = None;

    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    let supports_shell_span_bash = tauri::async_runtime::spawn_blocking(move || {
        resolve_unix_local_shell(Some(LocalTerminalProfile::ShellSpanBash), None, || {
            crate::terminal_command::artifacts::resource_root(&app)
        })
        .is_ok()
    })
    .await
    .map_err(|_| "local terminal worker failed".to_string())?;
    #[cfg(all(not(windows), not(all(target_os = "macos", target_arch = "aarch64"))))]
    let supports_shell_span_bash = {
        let _ = app;
        false
    };
    #[cfg(windows)]
    let supports_shell_span_bash = false;

    Ok(LocalTerminalOptions {
        default_shell_path,
        default_shell_kind,
        supports_shell_span_bash,
    })
}

#[cfg(not(windows))]
fn default_unix_local_shell(default_shell: Option<String>) -> String {
    default_shell.unwrap_or_else(|| "/bin/sh".into())
}

#[cfg(not(windows))]
pub(crate) fn resolve_unix_local_shell(
    profile: Option<LocalTerminalProfile>,
    default_shell: Option<String>,
    resource_root: impl FnOnce() -> Result<std::path::PathBuf, String>,
) -> Result<String, String> {
    match profile {
        None => Ok(default_unix_local_shell(default_shell)),
        Some(LocalTerminalProfile::ShellSpanBash) => {
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            {
                crate::terminal_command::artifacts::shellspan_bash(&resource_root()?)?
                    .into_os_string()
                    .into_string()
                    .map_err(|_| "TERMINAL_NATIVE_PATH_INVALID".into())
            }
            #[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
            {
                let _ = resource_root;
                Err("TERMINAL_NATIVE_PROFILE_UNSUPPORTED".into())
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn create_local_session(
    app: AppHandle,
    state: State<'_, SessionManager>,
    cols: u16,
    rows: u16,
    replaces_session_id: Option<String>,
    native_input_protocol: Option<String>,
    local_profile: Option<LocalTerminalProfile>,
    working_directory: Option<String>,
) -> Result<SessionSummary, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        create_local_session_blocking(
            app,
            &state,
            cols,
            rows,
            replaces_session_id,
            native_input_protocol,
            local_profile,
            working_directory,
            None,
        )
    })
    .await
    .map_err(|_| "local terminal worker failed".to_string())?
}

#[tauri::command]
pub(crate) async fn open_local_sandbox_terminal(
    app: AppHandle,
    state: State<'_, SessionManager>,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    agent_session_id: String,
    cols: u16,
    rows: u16,
    replaces_session_id: Option<String>,
) -> Result<SessionSummary, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (
            app,
            state,
            agent_runtime,
            agent_session_id,
            cols,
            rows,
            replaces_session_id,
        );
        Err(
            "LOCAL_SANDBOX_VISIBLE_PTY_UNSUPPORTED: managed sandbox visible terminal requires macOS"
                .into(),
        )
    }
    #[cfg(target_os = "macos")]
    {
        let prior = agent_runtime
            .terminal_broker()
            .active_sandbox_transports_for_agent(&agent_session_id)?;
        let mut closed_ids = std::collections::HashSet::new();
        for (existing_id, _) in prior {
            closed_ids.insert(existing_id.clone());
            let _ = agent_runtime.close_terminal(&state, &existing_id).await;
        }
        if let Some(replaces_id) = replaces_session_id.as_deref() {
            if !closed_ids.contains(replaces_id) {
                let _ = agent_runtime.close_terminal(&state, replaces_id).await;
            }
        }
        let state = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            create_local_session_blocking(
                app,
                &state,
                cols,
                rows,
                replaces_session_id,
                Some(crate::terminal_command::protocol::PROTOCOL.to_string()),
                None,
                None,
                Some(agent_session_id),
            )
        })
        .await
        .map_err(|_| "local sandbox terminal worker failed".to_string())?
    }
}

fn local_terminal_rollouts(app: &AppHandle) -> Result<(bool, bool), String> {
    let runtime = app
        .try_state::<crate::agent_runtime::AgentRuntime>()
        .ok_or_else(|| "terminal broker runtime is unavailable".to_string())?;
    let broker_enabled = runtime.terminal_broker_snapshot(None)?.rollout.enabled;
    let shell_integration_enabled =
        broker_enabled && runtime.terminal_shell_integration_enabled()?;
    Ok((broker_enabled, shell_integration_enabled))
}

#[allow(clippy::too_many_arguments)]
fn create_local_session_blocking(
    app: AppHandle,
    state: &SessionManager,
    cols: u16,
    rows: u16,
    replaces_session_id: Option<String>,
    native_input_protocol: Option<String>,
    local_profile: Option<LocalTerminalProfile>,
    working_directory: Option<String>,
    sandbox_agent_session_id: Option<String>,
) -> Result<SessionSummary, String> {
    #[cfg(windows)]
    if local_profile.is_some() {
        return Err("TERMINAL_NATIVE_PROFILE_UNSUPPORTED".into());
    }
    #[cfg(not(target_os = "macos"))]
    if sandbox_agent_session_id.is_some() {
        return Err(
            "LOCAL_SANDBOX_VISIBLE_PTY_UNSUPPORTED: managed sandbox visible terminal requires macOS"
                .into(),
        );
    }
    let session_id = Uuid::new_v4().to_string();
    let (terminal_broker_enabled, shell_integration_enabled) = local_terminal_rollouts(&app)?;
    if sandbox_agent_session_id.is_some()
        && (!terminal_broker_enabled || !shell_integration_enabled)
    {
        return Err(
            "LOCAL_SANDBOX_VISIBLE_PTY_UNAVAILABLE: terminal shell integration is disabled".into(),
        );
    }
    let predecessor_mode = if let Some(previous) = replaces_session_id.as_deref() {
        app.state::<crate::agent_runtime::AgentRuntime>()
            .terminal_broker_snapshot(Some(previous))?
            .session
            .map(|session| session.input_mode)
    } else {
        None
    };
    let native_family = predecessor_mode.is_some();
    let native_client =
        native_input_protocol.as_deref() == Some(crate::terminal_command::protocol::PROTOCOL);
    #[cfg(windows)]
    let (shell, mut prepared_native, windows_fallback_reason) = prepare_windows_local_shell(
        &app,
        native_client && shell_integration_enabled,
        &session_id,
    );
    #[cfg(not(windows))]
    let windows_fallback_reason: Option<String> = None;
    #[cfg(not(windows))]
    let shell = if sandbox_agent_session_id.is_some() {
        "/bin/zsh".to_string()
    } else {
        resolve_unix_local_shell(local_profile, std::env::var("SHELL").ok(), || {
            crate::terminal_command::artifacts::resource_root(&app)
        })?
    };
    let shell_kind = TerminalShellKind::detect(&shell);
    let title = std::path::Path::new(&shell)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("Local")
        .to_string();
    let mut summary = SessionSummary {
        session_id: session_id.clone(),
        title,
        host: "local".to_string(),
        port: 0,
        username: std::env::var(if cfg!(target_os = "windows") {
            "USERNAME"
        } else {
            "USER"
        })
        .unwrap_or_else(|_| "local".to_string()),
        terminal_session_id: None,
        terminal_generation: None,
        pty_info: crate::models::SessionPtyInfo::local(),
    };
    summary.pty_info.local_profile = local_profile;
    #[cfg(unix)]
    let mut prepared_native = if native_client
        && shell_integration_enabled
        && matches!(shell_kind, TerminalShellKind::Bash | TerminalShellKind::Zsh)
    {
        crate::terminal_command::artifacts::resource_root(&app)
            .and_then(|resource_root| {
                #[cfg(all(
                    feature = "native-input-acceptance",
                    debug_assertions,
                    target_os = "macos",
                    target_arch = "aarch64"
                ))]
                if matches!(
                    std::env::var("SHELLSPAN_ACCEPTANCE_SUBMISSION_SCENARIO").as_deref(),
                    Ok("resource-manifest-mismatch" | "experimental-profile")
                )
                {
                    let negative_root = terminal_acceptance_directory()?.join("manifest-negative-resources");
                    if !crate::terminal_command::acceptance_trace::enabled()
                        || std::fs::canonicalize(&negative_root).ok().as_ref() != Some(&negative_root)
                        || !negative_root.is_dir()
                    {
                        return Err("TERMINAL_ACCEPTANCE_NEGATIVE_MANIFEST_SCOPE_MISMATCH".into());
                    }
                    let result = crate::terminal_command::local::PreparedNativeBash::prepare(
                        std::path::Path::new(&shell), &negative_root,
                    );
                    crate::terminal_command::acceptance_trace::record(
                        "native-manifest-negative-preflight-result",
                        serde_json::json!({
                            "transportSessionId":session_id,"shell":shell,"resourceRoot":resource_root,
                            "negativeRoot":negative_root,"accepted":result.is_ok(),"error":result.as_ref().err()
                        }),
                    )?;
                    return result;
                }
                crate::terminal_command::local::PreparedNativeBash::prepare(
                    std::path::Path::new(&shell),
                    &resource_root,
                )
            })
            .ok()
    } else {
        None
    };
    #[cfg(any(unix, windows))]
    let native_mode = if native_client && shell_integration_enabled && shell_kind.supported() {
        Some(if prepared_native.is_some() {
            crate::terminal_command::protocol::InputMode::NativeInline
        } else {
            crate::terminal_command::protocol::InputMode::Raw
        })
    } else if native_family || native_input_protocol.is_some() && shell_kind.supported() {
        Some(crate::terminal_command::protocol::InputMode::Raw)
    } else {
        None
    };
    #[cfg(not(any(unix, windows)))]
    let native_mode: Option<crate::terminal_command::protocol::InputMode> = None;
    summary.pty_info.input_mode = native_mode;
    #[cfg(unix)]
    let local_zle_bootstrap = prepared_native.as_ref().and_then(|native| {
        let bootstrap = native.zle_bootstrap_lifetime()?;
        // The verified ZLE Core measures the whole PTY stream. Give the
        // renderer its width policy before the login files finish; only the
        // broker can grant native input after the private handshake.
        summary.pty_info.native_display_binding = Some(native.profile.display_binding());
        Some(bootstrap)
    });
    #[cfg(windows)]
    if let Some(native) = prepared_native.as_ref() {
        // Selected local rendering is verified independently of peer readiness.
        // The suspended Shell negotiates actual input capabilities after resume.
        summary.pty_info.native_display_binding = Some(native.profile.display_binding());
    }
    let prepared_integration = if shell_integration_enabled
        && shell_kind.supported()
        && native_mode.is_none()
    {
        let prepared = app
            .path()
            .home_dir()
            .map_err(|error| format!("failed to resolve shell integration home directory: {error}"))
            .and_then(|home| {
                PreparedLocalShellIntegration::prepare(
                    shell_kind,
                    &crate::shellspan_data_dir(&home),
                )
            });
        match prepared {
            Ok(integration) => Some(integration),
            Err(error) => {
                warn!(
                    "Failed to prepare local shell integration session_id={session_id} shell_kind={shell_kind:?}: {error}"
                );
                None
            }
        }
    } else {
        None
    };

    #[cfg(windows)]
    let pty_system: Box<dyn portable_pty::PtySystem + Send> = match &prepared_native {
        Some(native) => Box::new(native.pty_system()),
        None => native_pty_system(),
    };
    #[cfg(not(windows))]
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.max(1),
            cols: cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| {
            error!("Failed to create local terminal session_id={session_id}: {error}");
            format!("failed to create local terminal: {error}")
        })?;
    let executable = std::path::PathBuf::from(&shell);
    #[cfg(unix)]
    let executable = prepared_native
        .as_ref()
        .and_then(|native| native.shell_override())
        .map(std::path::Path::to_path_buf)
        .unwrap_or(executable);
    #[cfg(target_os = "macos")]
    let (command, prepared_sandbox_pty, sandbox_binding, sandbox_blocked_domains) = if let Some(
        agent_session_id,
    ) =
        sandbox_agent_session_id.as_deref()
    {
        let native = prepared_native.as_mut().filter(|n| n.is_zle()).ok_or_else(|| {
                "LOCAL_SANDBOX_VISIBLE_PTY_UNAVAILABLE: verified ZLE shell integration is unavailable"
                    .to_string()
            })?;
        let database = app.state::<Database>();
        database.require_agent_sandbox_enabled()?;
        let runtime = app
            .try_state::<crate::agent_runtime::AgentRuntime>()
            .ok_or_else(|| "Agent runtime is unavailable".to_string())?;
        let network_policy = runtime
            .native_engine()
            .effective_sandbox_network_policy(&database, agent_session_id)?;
        let snapshot = runtime.session(agent_session_id)?;
        let target = snapshot
            .header
            .target
            .ok_or_else(|| "Agent Session has no target".to_string())?;
        if target.local_sandbox_required != Some(crate::agent_runtime::LocalSandboxKind::MacNono) {
            return Err(
                    "LOCAL_SANDBOX_VISIBLE_PTY_UNAVAILABLE: Agent Session does not require macOS nono sandbox"
                        .into(),
                );
        }
        let workspace_cwd = target
            .cwd
            .as_deref()
            .ok_or_else(|| "Managed local sandbox workspace is missing".to_string())?;
        let home_dir = app.path().home_dir().map_err(|error| error.to_string())?;
        let data_dir = crate::shellspan_data_dir(&home_dir);
        let resource_dir = app.path().resource_dir().ok();
        let (prepared_pty, mut cmd) =
            crate::agent_runtime::mac_sandbox::PreparedMacSandboxPty::prepare(
                &data_dir,
                std::path::Path::new(workspace_cwd),
                resource_dir.as_deref(),
                network_policy,
                native.nip_root_path(),
                &native.control_socket_path(),
                &executable,
            )?;
        native.configure_sandbox_zle(&mut cmd)?;
        let binding = prepared_pty.binding(agent_session_id);
        let blocked_domains = prepared_pty.blocked_domains_handle();
        summary.pty_info.sandbox_binding = Some(binding.clone());
        (cmd, Some(prepared_pty), Some(binding), blocked_domains)
    } else {
        let mut cmd = CommandBuilder::new(&executable);
        configure_local_terminal_environment(&mut cmd);
        if shell_kind == TerminalShellKind::Bash {
            configure_local_bash_locale(&mut cmd);
        }
        let home = std::env::var_os("SHELLSPAN_LOCAL_HOME");
        #[cfg(all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ))]
        let home = if home.is_some()
            && crate::agent_runtime::mac_sandbox_preview_active()
            && !app.state::<Database>().agent_sandbox_enabled()?
        {
            None
        } else {
            home
        };
        configure_local_terminal_home(&mut cmd, home.as_deref())?;
        configure_local_terminal_cwd(&mut cmd, working_directory.as_deref())?;
        if let Some(native) = prepared_native.as_ref() {
            native.configure(&mut cmd)?;
        }
        if let Some(integration) = prepared_integration.as_ref() {
            integration.configure_command(&mut cmd)?;
        } else if native_mode != Some(crate::terminal_command::protocol::InputMode::NativeInline) {
            cmd.arg("-l");
        }
        (cmd, None, None, None)
    };
    #[cfg(not(target_os = "macos"))]
    let command = {
        let mut command = CommandBuilder::new(executable);
        #[cfg(windows)]
        command.set_start_suspended(true);
        configure_local_terminal_environment(&mut command);
        #[cfg(unix)]
        if shell_kind == TerminalShellKind::Bash {
            configure_local_bash_locale(&mut command);
        }
        let home = std::env::var_os("SHELLSPAN_LOCAL_HOME");
        configure_local_terminal_home(&mut command, home.as_deref())?;
        configure_local_terminal_cwd(&mut command, working_directory.as_deref())?;
        #[cfg(any(unix, windows))]
        if let Some(native) = prepared_native.as_ref() {
            native.configure(&mut command)?;
        }
        if let Some(integration) = prepared_integration.as_ref() {
            integration.configure_command(&mut command)?;
        } else if !cfg!(target_os = "windows")
            && native_mode != Some(crate::terminal_command::protocol::InputMode::NativeInline)
        {
            command.arg("-l");
        }
        command
    };
    let writer = crate::local_terminal_input::take_writer(pair.master.as_ref(), shell_kind)
        .map_err(|error| {
            error!("Failed to take local terminal writer session_id={session_id}: {error}");
            format!("failed to write local terminal: {error}")
        })?;
    let mut child = pair.slave.spawn_command(command).map_err(|error| {
        error!("Failed to start local shell session_id={session_id} shell={shell}: {error}");
        format!("failed to start local shell: {error}")
    })?;
    #[cfg(target_os = "macos")]
    let sandbox_pty_guard = if let Some(prepared_pty) = prepared_sandbox_pty {
        let Some(child_pid) = child.process_id() else {
            let _ = terminate_failed_local_child(child.as_mut(), move || {
                drop(writer);
            });
            return Err(
                "MAC_SANDBOX_START_FAILED: sandbox launcher did not expose a process id".into(),
            );
        };
        match prepared_pty.activate(child_pid) {
            Ok(guard) => Some(guard),
            Err(error) => {
                let _ = terminate_failed_local_child(child.as_mut(), move || {
                    drop(writer);
                });
                return Err(error);
            }
        }
    } else {
        None
    };
    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    if std::env::var("SHELLSPAN_ACCEPTANCE_SUBMISSION_CUT").as_deref() == Ok("input-in-progress")
        || (std::env::var("SHELLSPAN_ACCEPTANCE_SUBMISSION_CUT").as_deref() == Ok("accept-receipt")
            && std::env::var("SHELLSPAN_ACCEPTANCE_SUBMISSION_SCENARIO").as_deref()
                == Ok("transport-disconnect"))
    {
        crate::terminal_command::acceptance_trace::record(
            "owned-native-shell-started",
            serde_json::json!({"transportSessionId":session_id,"childPid":child.process_id(),"executable":executable}),
        )?;
    }
    #[cfg(windows)]
    if let Some(native) = prepared_native.as_mut() {
        native.bind_process(child.process_id());
    }
    drop(pair.slave);
    let mut reader = match pair.master.try_clone_reader() {
        Ok(reader) => reader,
        Err(error) => {
            error!("Failed to clone local terminal reader session_id={session_id}: {error}");
            let master = pair.master;
            let cleanup_errors = terminate_failed_local_child(child.as_mut(), move || {
                drop(writer);
                drop(master);
            });
            return Err(attachment_failure_message(
                &format!("failed to read local terminal: {error}"),
                cleanup_errors,
            ));
        }
    };
    let master = pair.master;
    let (tx, rx) = unbounded::<SessionCommand>();
    let (output_state_tx, output_state_rx) = bounded::<()>(1);
    let output_ready = Arc::new(AtomicBool::new(false));
    let output_paused = Arc::new(AtomicBool::new(false));
    let worker_shutdown = match state.insert_with_shutdown(
        session_id.clone(),
        ManagedSession {
            sender: SessionCommandSender::Event(tx),
            waker: None,
            output_state_sender: Some(output_state_tx),
            status: StatusEvent {
                session_id: session_id.clone(),
                status: SessionStatus::Connected,
                message: Some("local shell ready".to_string()),
            },
            output_ready: output_ready.clone(),
            output_paused: output_paused.clone(),
            terminal_kind: SessionTerminalKind::Local,
            identity: SessionIdentity {
                title: summary.title.clone(),
                host: summary.host.clone(),
                port: summary.port,
                username: summary.username.clone(),
            },
        },
    ) {
        Ok(sender) => sender,
        Err(message) => {
            error!("Failed to register local session session_id={session_id}: {message}");
            let cleanup_errors = terminate_failed_local_child(child.as_mut(), move || {
                drop(writer);
                drop(master);
                drop(reader);
            });
            return Err(if cleanup_errors.is_empty() {
                message
            } else {
                format!("{message}; cleanup: {}", cleanup_errors.join("; "))
            });
        }
    };

    let transport_kind = summary.pty_info.transport_kind;
    let broker_attachment = app
        .try_state::<crate::agent_runtime::AgentRuntime>()
        .ok_or_else(|| "terminal broker runtime is unavailable".to_string())
        .and_then(|runtime| {
            runtime.attach_native_terminal_transport(
                &session_id,
                replaces_session_id.as_deref(),
                transport_kind,
                crate::terminal_broker::TerminalGeometry::new(u32::from(cols), u32::from(rows)),
                native_mode.unwrap_or(crate::terminal_command::protocol::InputMode::Raw),
            )
        });
    match broker_attachment {
        Ok(Some(attachment)) => {
            summary.terminal_session_id = Some(attachment.terminal_session_id);
            summary.terminal_generation = Some(attachment.terminal_generation);
            #[cfg(unix)]
            if let Some(runtime) = app.try_state::<crate::agent_runtime::AgentRuntime>() {
                #[cfg(target_os = "macos")]
                if let Some(binding) = sandbox_binding.clone() {
                    if let Err(error) = runtime.terminal_broker().attach_local_sandbox_binding(
                        &session_id,
                        binding,
                        sandbox_blocked_domains.clone(),
                    ) {
                        let _ = runtime.close_terminal_broker_transport(
                            &session_id,
                            crate::terminal_broker::TerminalGenerationCloseReason::TransportDisconnected,
                        );
                        return Err(rollback_local_broker_attachment_failure(
                            state,
                            &session_id,
                            child.as_mut(),
                            move || {
                                drop(writer);
                                drop(master);
                                drop(reader);
                            },
                            &error,
                        ));
                    }
                }
                if let Some(probe) =
                    crate::local_terminal_input::PtyEchoProbe::from_master(master.as_ref())
                {
                    let _ = runtime
                        .terminal_broker()
                        .attach_local_echo_probe(&session_id, probe);
                }
            }
        }
        Ok(None) if !terminal_broker_enabled => {}
        Ok(None) => {
            return Err(rollback_local_broker_attachment_failure(
                state,
                &session_id,
                child.as_mut(),
                move || {
                    drop(writer);
                    drop(master);
                    drop(reader);
                },
                "local transport was created without a required broker attachment",
            ));
        }
        Err(error) => {
            return Err(rollback_local_broker_attachment_failure(
                state,
                &session_id,
                child.as_mut(),
                move || {
                    drop(writer);
                    drop(master);
                    drop(reader);
                },
                &error,
            ));
        }
    }

    #[cfg(unix)]
    let mut tty_recovery = if shell_kind == TerminalShellKind::Zsh {
        prepared_native
            .as_ref()
            .map(|native| native.tty_recovery_root())
            .or_else(|| {
                prepared_integration
                    .as_ref()
                    .map(|shell| shell.tty_recovery_root())
            })
            .map(crate::terminal_display_recovery::TtyRecoveryWatcher::new)
    } else {
        None
    };
    let mut terminal_integration_control = None;
    #[cfg(any(unix, windows))]
    let mut native_control = None;
    #[cfg(windows)]
    let mut native_origin = None;
    if terminal_broker_enabled {
        let Some(runtime) = app.try_state::<crate::agent_runtime::AgentRuntime>() else {
            return Err(rollback_local_broker_attachment_failure(
                state,
                &session_id,
                child.as_mut(),
                move || {
                    drop(writer);
                    drop(master);
                    drop(reader);
                },
                "terminal integration runtime is unavailable",
            ));
        };
        #[cfg(any(unix, windows))]
        if let Some(native) = prepared_native {
            let probe = match runtime.register_native_terminal(&session_id, native.profile.clone())
            {
                Ok(probe) => probe,
                Err(error) => {
                    let _ = runtime.close_terminal_broker_transport(
                        &session_id,
                        crate::terminal_broker::TerminalGenerationCloseReason::TransportDisconnected,
                    );
                    return Err(rollback_local_broker_attachment_failure(
                        state,
                        &session_id,
                        child.as_mut(),
                        move || {
                            drop(writer);
                            drop(master);
                            drop(reader);
                        },
                        &error,
                    ));
                }
            };
            #[cfg(unix)]
            let _ = runtime
                .terminal_broker()
                .arm_display_recovery(&session_id, native.display_recovery_token());
            #[cfg(windows)]
            {
                native_origin =
                    native.start_display_origin(app.clone(), session_id.clone(), &probe.connection);
            }
            let event_app = app.clone();
            let event_id = session_id.clone();
            let closed_app = app.clone();
            let closed_id = session_id.clone();
            native_control = Some(native.start(
                probe,
                move |message| {
                    let runtime = event_app
                        .try_state::<crate::agent_runtime::AgentRuntime>()
                        .ok_or("TERMINAL_NATIVE_RUNTIME_UNAVAILABLE")?;
                    runtime.accept_native_terminal_message(&event_id, message)?;
                    emit_terminal_integration_state(&event_app, &event_id);
                    Ok(())
                },
                move || {
                    if let Some(runtime) =
                        closed_app.try_state::<crate::agent_runtime::AgentRuntime>()
                    {
                        let _ = runtime.native_terminal_control_closed(&closed_id);
                    }
                    emit_terminal_integration_state(&closed_app, &closed_id);
                },
            ));
        }
        if let Some(integration) = prepared_integration {
            #[cfg(unix)]
            let _ = runtime
                .terminal_broker()
                .arm_display_recovery(&session_id, integration.display_recovery_token());
            let integration_id = integration.integration_id().to_string();
            if let Err(error) = runtime.register_terminal_integration_channel(
                &session_id,
                &integration_id,
                integration.shell(),
            ) {
                let _ = runtime.close_terminal_broker_transport(
                    &session_id,
                    crate::terminal_broker::TerminalGenerationCloseReason::TransportDisconnected,
                );
                return Err(rollback_local_broker_attachment_failure(
                    state,
                    &session_id,
                    child.as_mut(),
                    move || {
                        drop(writer);
                        drop(master);
                        drop(reader);
                    },
                    &error,
                ));
            }
            emit_terminal_integration_state(&app, &session_id);
            let event_app = app.clone();
            let event_session_id = session_id.clone();
            let event_integration_id = integration_id.clone();
            let closed_app = app.clone();
            let closed_session_id = session_id.clone();
            terminal_integration_control = Some(integration.start_reader(
                move |event| {
                    let runtime = event_app
                        .try_state::<crate::agent_runtime::AgentRuntime>()
                        .ok_or_else(|| "terminal integration runtime is unavailable".to_string())?;
                    runtime.accept_terminal_integration_event(
                        &event_session_id,
                        &event_integration_id,
                        event,
                    )?;
                    emit_terminal_integration_state(&event_app, &event_session_id);
                    Ok(())
                },
                move |error| {
                    let reason = if error.is_some() {
                        "controlChannelFailed"
                    } else {
                        "controlChannelClosed"
                    };
                    if let Some(runtime) =
                        closed_app.try_state::<crate::agent_runtime::AgentRuntime>()
                    {
                        let _ = runtime.terminal_integration_channel_closed(
                            &closed_session_id,
                            &integration_id,
                            reason,
                        );
                        emit_terminal_integration_state(&closed_app, &closed_session_id);
                    }
                },
            ));
        } else if native_mode != Some(crate::terminal_command::protocol::InputMode::NativeInline) {
            let reason = if !shell_integration_enabled {
                "shellIntegrationDisabled"
            } else if native_mode.is_some() {
                windows_fallback_reason
                    .as_deref()
                    .unwrap_or("nativeProfileMismatch")
            } else if !shell_kind.supported() {
                "unsupportedShell"
            } else {
                "bootstrapFailed"
            };
            if let Err(error) = if native_mode.is_some() {
                runtime.mark_terminal_integration_unavailable(&session_id, shell_kind, reason)
            } else {
                runtime.mark_terminal_integration_degraded(&session_id, shell_kind, reason)
            } {
                let _ = runtime.close_terminal_broker_transport(
                    &session_id,
                    crate::terminal_broker::TerminalGenerationCloseReason::TransportDisconnected,
                );
                return Err(rollback_local_broker_attachment_failure(
                    state,
                    &session_id,
                    child.as_mut(),
                    move || {
                        drop(writer);
                        drop(master);
                        drop(reader);
                    },
                    &error,
                ));
            }
            emit_terminal_integration_state(&app, &session_id);
        }
    }

    let worker_id = session_id.clone();
    #[cfg(unix)]
    let initialization_app = app.clone();
    let worker_output_ready = output_ready;
    let worker_output_paused = output_paused;
    let worker_identity = SessionIdentity {
        title: summary.title.clone(),
        host: summary.host.clone(),
        port: summary.port,
        username: summary.username.clone(),
    };
    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    let mut acceptance_wire = MacAcceptanceWireObserver::new(
        worker_id.clone(),
        summary.terminal_session_id.clone(),
        summary.terminal_generation,
    );
    thread::spawn(move || {
        let _terminal_integration_control = terminal_integration_control;
        #[cfg(windows)]
        let mut native_origin = native_origin;
        #[cfg(windows)]
        let native_bootstrap = native_control
            .as_ref()
            .map(|control| control.bootstrap_lifetime());
        let mut input_pump = {
            let event_app = app.clone();
            let event_id = worker_id.clone();
            crate::local_terminal_input::LocalInputPump::spawn(
                writer,
                master,
                #[cfg(any(unix, windows))]
                native_control,
                worker_id.clone(),
                move || {
                    if let Some(runtime) =
                        event_app.try_state::<crate::agent_runtime::AgentRuntime>()
                    {
                        let _ = runtime.native_terminal_control_closed(&event_id);
                    }
                    emit_terminal_integration_state(&event_app, &event_id);
                },
            )
        };
        let (output_tx, output_rx) = bounded::<Vec<u8>>(LOCAL_OUTPUT_QUEUE_CAPACITY);
        let (child_exit_tx, child_exit_rx) = bounded::<()>(1);
        #[cfg(unix)]
        let child_pid = child.process_id();
        let mut child_killer = child.clone_killer();
        let child_handle = thread::spawn(move || {
            #[cfg(windows)]
            let _native_bootstrap = native_bootstrap;
            let wait_result = child.wait();
            #[cfg(target_os = "macos")]
            if let Some(guard) = sandbox_pty_guard {
                guard.finish();
            }
            #[cfg(unix)]
            drop(local_zle_bootstrap);
            #[cfg(windows)]
            if wait_result.is_ok() {
                if let Some(bootstrap) = &_native_bootstrap {
                    bootstrap.confirm_host_exit();
                }
            }
            #[cfg(not(windows))]
            let _ = wait_result;
            let _ = child_exit_tx.send(());
        });
        let reader_id = worker_id.clone();
        let reader_handle = thread::spawn(move || {
            let mut buffer = [0_u8; 8192];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Err(error) => {
                        warn!("Local shell reader failed session_id={reader_id}: {error}");
                        break;
                    }
                    Ok(count) => {
                        if let Err(error) = output_tx.send(buffer[..count].to_vec()) {
                            warn!(
                                "Local shell output channel closed session_id={reader_id}: {error}"
                            );
                            break;
                        }
                    }
                }
            }
        });
        let _ = emit_status(
            &app,
            &worker_id,
            SessionStatus::Connected,
            Some("local shell ready".to_string()),
        );
        // The frontend attaches its event listeners asynchronously after the
        // session is created. On Windows, ConPTY emits a cursor position
        // query (ESC[6n) almost immediately and stalls the shell until the
        // terminal answers it; output emitted before the frontend is
        // listening would be lost and the shell would deadlock. Buffer
        // output until the frontend signals it is ready; the conservative
        // timeout keeps output flowing if the signal never arrives.
        let mut buffered_output: Vec<String> = Vec::new();
        let mut buffered_bytes = 0_usize;
        let output_wait_started = Instant::now();
        let mut output_live = false;
        let mut closed_by_user = false;
        let mut controller_dropped = false;
        let mut child_exited = false;
        let mut reader_closed = false;
        let mut pending_bytes: Vec<u8> = Vec::new();
        let mut pending_output = String::new();
        let never_output: Receiver<Vec<u8>> = never();
        let never_timeout: Receiver<Instant> = never();
        let startup_timeout = after(LOCAL_OUTPUT_READY_TIMEOUT);
        loop {
            let output_paused = worker_output_paused.load(AtomicOrdering::Relaxed);
            if should_release_local_startup_output(
                output_live,
                output_paused,
                worker_output_ready.load(AtomicOrdering::Relaxed),
                output_wait_started.elapsed(),
                buffered_bytes,
            ) {
                output_live = true;
                for chunk in buffered_output.drain(..) {
                    let _ = emit_data(&app, &worker_id, chunk);
                }
            }

            let selectable_output = if output_paused || reader_closed {
                &never_output
            } else {
                &output_rx
            };
            let selectable_startup_timeout = if !output_live && !output_paused {
                &startup_timeout
            } else {
                &never_timeout
            };
            let activity = wait_for_local_worker_activity(
                &rx,
                &child_exit_rx,
                &output_state_rx,
                selectable_output,
                selectable_startup_timeout,
            );

            match activity {
                LocalWorkerActivity::Command(Ok(
                    command @ (SessionCommand::Write(_)
                    | SessionCommand::WriteBytes(_)
                    | SessionCommand::NativeControl(_)
                    | SessionCommand::Resize { .. }),
                )) => {
                    if let Err(error) = input_pump.send(command) {
                        warn!("Local terminal input unavailable session_id={worker_id}: {error}");
                    }
                }
                #[cfg(any(windows, test))]
                LocalWorkerActivity::Command(Ok(SessionCommand::StartupReady)) => {
                    #[cfg(windows)]
                    if let Err(error) = child_killer.resume_startup() {
                        warn!("Failed to resume local startup session_id={worker_id}: {error}");
                        let _ = child_killer.kill();
                        break;
                    }
                }
                LocalWorkerActivity::Command(Ok(SessionCommand::Close)) => {
                    closed_by_user = true;
                    worker_output_paused.store(false, AtomicOrdering::Relaxed);
                    if let Err(error) = child_killer.kill() {
                        warn!("Failed to kill local shell session_id={worker_id}: {error}");
                    }
                    break;
                }
                LocalWorkerActivity::Command(Err(_)) => {
                    // The controller went away without a Close command; kill
                    // the shell so it does not outlive the session and the
                    // reader thread below can observe EOF and finish.
                    worker_output_paused.store(false, AtomicOrdering::Relaxed);
                    controller_dropped = true;
                    if let Err(error) = child_killer.kill() {
                        warn!("Failed to kill local shell session_id={worker_id}: {error}");
                    }
                    break;
                }
                LocalWorkerActivity::Output(Ok(bytes)) => {
                    #[cfg(unix)]
                    if let Some(recovery) = tty_recovery.as_mut() {
                        recovery.observe_local(&bytes);
                    }
                    #[cfg(all(
                        feature = "native-input-acceptance",
                        debug_assertions,
                        target_os = "macos",
                        target_arch = "aarch64"
                    ))]
                    acceptance_wire.output(&app, &bytes);
                    observe_terminal_raw_output(&app, &worker_id, &bytes);
                    pending_bytes.extend_from_slice(&bytes);
                    for bytes in output_rx
                        .try_iter()
                        .take(LOCAL_OUTPUT_DRAIN_BUDGET.saturating_sub(1))
                    {
                        #[cfg(unix)]
                        if let Some(recovery) = tty_recovery.as_mut() {
                            recovery.observe_local(&bytes);
                        }
                        #[cfg(all(
                            feature = "native-input-acceptance",
                            debug_assertions,
                            target_os = "macos",
                            target_arch = "aarch64"
                        ))]
                        acceptance_wire.output(&app, &bytes);
                        observe_terminal_raw_output(&app, &worker_id, &bytes);
                        pending_bytes.extend_from_slice(&bytes);
                    }
                    drain_decoded_output(&mut pending_bytes, &mut pending_output);
                    if !pending_output.is_empty() {
                        if output_live {
                            let _ =
                                emit_data(&app, &worker_id, std::mem::take(&mut pending_output));
                        } else {
                            buffered_bytes += pending_output.len();
                            buffered_output.push(std::mem::take(&mut pending_output));
                        }
                    }
                }
                LocalWorkerActivity::Output(Err(_)) => reader_closed = true,
                LocalWorkerActivity::ChildExited => {
                    child_exited = true;
                    break;
                }
                LocalWorkerActivity::OutputStateChanged => {}
                LocalWorkerActivity::StartupTimeout => {
                    #[cfg(windows)]
                    if let Err(error) = child_killer.resume_startup() {
                        warn!(
                            "Failed to resume local startup on timeout session_id={worker_id}: {error}"
                        );
                    }
                }
            }
        }
        // Wait for the reader thread to finish so output still in flight
        #[cfg(windows)]
        drop(native_origin.take());
        // (e.g. the shell's final exit message) is not lost, then flush.
        // Releasing the PTY lets a reader blocked in read observe EOF, and
        // the watchdog bounds the wait: a grandchild process can keep the
        // slave open and block the reader forever, in which case the reader
        // stays detached and its next send fails once the output receiver is
        // dropped at the end of this closure.
        worker_output_paused.store(false, AtomicOrdering::Relaxed);
        #[cfg(unix)]
        if let Some(runtime) = app.try_state::<crate::agent_runtime::AgentRuntime>() {
            let _ = runtime
                .terminal_broker()
                .detach_local_echo_probe(&worker_id);
        }
        input_pump.stop();
        let mut input_closed = false;
        let shutdown_timeout = after(LOCAL_READER_SHUTDOWN_TIMEOUT);
        #[cfg(all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ))]
        let mut shutdown_timed_out = false;
        while !reader_closed || !child_exited || !input_closed {
            let selectable_output = if reader_closed {
                &never_output
            } else {
                &output_rx
            };
            let never_child: Receiver<()> = never();
            let selectable_child = if child_exited {
                &never_child
            } else {
                &child_exit_rx
            };
            let never_input: Receiver<()> = never();
            let selectable_input = if input_closed {
                &never_input
            } else {
                input_pump.finished()
            };
            crossbeam_channel::select_biased! {
                recv(shutdown_timeout) -> _ => {
                    #[cfg(unix)]
                    if !child_exited || !reader_closed {
                        if let Some(pid) = child_pid {
                            let pgid = pid as libc::pid_t;
                            if pgid > 0 {
                                let _ = unsafe { libc::kill(-pgid, libc::SIGKILL) };
                            }
                        }
                    }
                    #[cfg(all(
                        feature = "native-input-acceptance",
                        debug_assertions,
                        target_os = "macos",
                        target_arch = "aarch64"
                    ))]
                    { shutdown_timed_out = true; }
                    warn!("Local shell shutdown did not complete session_id={worker_id}; detaching remaining waiter");
                    break;
                },
                recv(selectable_output) -> output => match output {
                    Ok(bytes) => {
                        #[cfg(all(
                            feature = "native-input-acceptance",
                            debug_assertions,
                            target_os = "macos",
                            target_arch = "aarch64"
                        ))]
                        acceptance_wire.output(&app, &bytes);
                        observe_terminal_raw_output(&app, &worker_id, &bytes);
                        pending_bytes.extend_from_slice(&bytes);
                    }
                    Err(_) => reader_closed = true,
                },
                recv(selectable_child) -> _ => child_exited = true,
                recv(selectable_input) -> _ => {
                    input_closed = true;
                },
            }
        }
        if input_closed {
            if let Err(error) = input_pump.join_finished() {
                warn!("Local terminal input shutdown failed session_id={worker_id}: {error}");
            }
        }
        if reader_closed {
            let _ = reader_handle.join();
        }
        if child_exited {
            let _ = child_handle.join();
        }
        while let Ok(bytes) = output_rx.try_recv() {
            #[cfg(all(
                feature = "native-input-acceptance",
                debug_assertions,
                target_os = "macos",
                target_arch = "aarch64"
            ))]
            acceptance_wire.output(&app, &bytes);
            observe_terminal_raw_output(&app, &worker_id, &bytes);
            pending_bytes.extend_from_slice(&bytes);
        }
        drain_decoded_output(&mut pending_bytes, &mut pending_output);
        if !pending_output.is_empty() {
            if output_live || worker_output_ready.load(AtomicOrdering::Relaxed) {
                output_live = true;
                buffered_output.push(std::mem::take(&mut pending_output));
            } else {
                buffered_bytes += pending_output.len();
                buffered_output.push(std::mem::take(&mut pending_output));
            }
        }
        let has_gated_output = buffered_bytes > 0
            || !buffered_output.is_empty()
            || !pending_bytes.is_empty()
            || !pending_output.is_empty();
        while !output_live && has_gated_output && !closed_by_user && !controller_dropped {
            let output_paused = worker_output_paused.load(AtomicOrdering::Relaxed);
            if should_release_local_startup_output(
                output_live,
                output_paused,
                worker_output_ready.load(AtomicOrdering::Relaxed),
                output_wait_started.elapsed(),
                buffered_bytes,
            ) {
                output_live = true;
                break;
            }
            let selectable_startup_timeout = if output_paused {
                &never_timeout
            } else {
                &startup_timeout
            };
            crossbeam_channel::select_biased! {
                recv(rx) -> command => match command {
                    Ok(SessionCommand::Close) => {
                        closed_by_user = true;
                        break;
                    }
                    Err(_) => {
                        break;
                    }
                    Ok(SessionCommand::Write(_))
                    | Ok(SessionCommand::WriteBytes(_))
                    | Ok(SessionCommand::NativeControl(_))
                    | Ok(SessionCommand::Resize { .. }) => {}
                    #[cfg(any(windows, test))]
                    Ok(SessionCommand::StartupReady) => {}
                },
                recv(output_state_rx) -> state => {
                    if state.is_err() {
                        break;
                    }
                },
                recv(selectable_startup_timeout) -> _ => {}
            }
        }
        if output_live {
            for chunk in buffered_output.drain(..) {
                let _ = emit_data(&app, &worker_id, chunk);
            }
            flush_pending_output(&app, &worker_id, &mut pending_bytes, &mut pending_output);
        } else if buffered_bytes > 0 {
            debug!(
                "Dropping gated local output after session ended before frontend ready session_id={} bytes={}",
                worker_id, buffered_bytes
            );
        }
        let reason = if closed_by_user {
            "local shell closed"
        } else {
            "local shell exited"
        };
        let _ = emit_status(
            &app,
            &worker_id,
            SessionStatus::Disconnected,
            Some(reason.to_string()),
        );
        let _ = emit_closed(
            &app,
            &worker_id,
            Some(worker_identity),
            Some(reason.to_string()),
            if closed_by_user {
                ClosedReasonKind::LocalClose
            } else {
                ClosedReasonKind::RemoteExit
            },
            false,
        );
        #[cfg(all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ))]
        acceptance_wire.finish(&app, serde_json::json!({
            "readerStopped":reader_closed,"childWaiterFinished":child_exited,"inputStopped":input_closed,
            "timedOut":shutdown_timed_out,"closedByUser":closed_by_user,"controllerDropped":controller_dropped,
        }));
        let _ = worker_shutdown.send(());
    });
    info!("Created local session session_id={session_id} shell={shell}");
    #[cfg(unix)]
    if native_mode == Some(crate::terminal_command::protocol::InputMode::NativeInline)
        && summary.pty_info.native_display_binding.is_none()
    {
        if let Some(runtime) = initialization_app.try_state::<crate::agent_runtime::AgentRuntime>()
        {
            summary.pty_info.native_display_binding =
                match runtime.wait_native_initialization(&session_id, Duration::from_secs(5)) {
                    Ok(binding) => binding,
                    Err(error) => {
                        let cleanup_error = state.close(&session_id).err();
                        return Err(attachment_failure_message(
                            &error,
                            cleanup_error.into_iter().collect(),
                        ));
                    }
                };
        }
    }
    Ok(summary)
}

#[tauri::command]
pub(crate) fn write_session(
    state: State<'_, SessionManager>,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    let result = agent_runtime.write_user_terminal_input(&state, &session_id, data);
    if let Err(error) = &result {
        warn!("Failed to write SSH session input session_id={session_id}: {error}");
    }
    result
}

/// Resolves an existing display-only request. It cannot create a binding or write input.
#[tauri::command]
pub(crate) fn respond_terminal_prompt_origin(
    registry: State<'_, crate::terminal_display_origin::DisplayOriginRegistry>,
    response: crate::terminal_display_origin::DisplayOriginResponse,
) -> Result<(), String> {
    registry.respond(response)
}

#[tauri::command]
pub(crate) fn write_session_bytes(
    state: State<'_, SessionManager>,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    session_id: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    const MAX_BINARY_INPUT_BYTES: usize = 4 * 1024;
    if bytes.is_empty() || bytes.len() > MAX_BINARY_INPUT_BYTES {
        return Err("terminal binary input is outside the allowed size".to_string());
    }
    let result = agent_runtime.write_user_terminal_binary_input(&state, &session_id, bytes);
    if let Err(error) = &result {
        warn!("Failed to write binary terminal input session_id={session_id}: {error}");
    }
    result
}

#[tauri::command]
pub(crate) fn get_session_status(
    state: State<'_, SessionManager>,
    session_id: String,
) -> Result<StatusEvent, String> {
    state.status(&session_id)
}

#[tauri::command]
pub(crate) async fn get_terminal_display_snapshot(
    runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    session_id: String,
    terminal_session_id: String,
    terminal_generation: u64,
) -> Result<crate::terminal_broker::TerminalDisplaySnapshot, String> {
    let broker = runtime.terminal_broker().clone();
    tauri::async_runtime::spawn_blocking(move || {
        broker.terminal_display_snapshot(&session_id, &terminal_session_id, terminal_generation)
    })
    .await
    .map_err(|_| "terminal display snapshot worker failed".to_string())?
}

#[tauri::command]
pub(crate) fn mark_session_ready(
    app: AppHandle,
    state: State<'_, SessionManager>,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    session_id: String,
) -> Result<(), String> {
    state.mark_output_ready(&session_id)?;
    if let Err(error) = agent_runtime.mark_terminal_broker_output_ready(&session_id) {
        warn!("Failed to update terminal broker output readiness session_id={session_id}: {error}");
    }
    emit_terminal_integration_state(&app, &session_id);
    Ok(())
}

#[tauri::command]
pub(crate) fn set_session_output_paused(
    state: State<'_, SessionManager>,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    session_id: String,
    paused: bool,
) -> Result<(), String> {
    state.set_output_paused(&session_id, paused)?;
    if let Err(error) = agent_runtime.set_terminal_broker_output_paused(&session_id, paused) {
        warn!("Failed to update terminal broker backpressure session_id={session_id}: {error}");
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn resize_session(
    state: State<'_, SessionManager>,
    recorder: State<'_, crate::terminal_recorder::TerminalRecorder>,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    display_origin: State<'_, crate::terminal_display_origin::DisplayOriginRegistry>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let geometry = crate::terminal_broker::TerminalGeometry::new(cols, rows);
    let (cols, rows) = (geometry.columns, geometry.rows);
    let result = state.resize(&session_id, cols, rows);
    if let Err(error) = &result {
        warn!(
            "Failed to resize SSH session session_id={} cols={} rows={}: {}",
            session_id, cols, rows, error
        );
    }
    if result.is_ok() {
        recorder.resize(&session_id, cols, rows);
        if let Err(error) = agent_runtime.resize_terminal_broker(&session_id, cols, rows) {
            warn!("Failed to update terminal broker geometry session_id={session_id}: {error}");
        }
        display_origin.notify_resize(&session_id, cols, rows);
    }
    result
}

#[tauri::command]
pub(crate) fn get_terminal_broker_snapshot(
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    session_id: Option<String>,
) -> Result<crate::terminal_broker::TerminalBrokerSnapshot, String> {
    agent_runtime.terminal_broker_snapshot(session_id.as_deref())
}

#[tauri::command]
pub(crate) async fn notify_terminal_command(
    app: AppHandle,
    title: String,
    body: String,
) -> Result<(), String> {
    crate::notifications::dispatch_desktop_notification(
        app,
        crate::notifications::DesktopNotificationRequest {
            title,
            body,
            target: Some(crate::notifications::DesktopNotificationTarget::None),
            urgency: None,
        },
    )
    .await
    .map_err(|_| "terminal notification text is invalid".into())
}

#[tauri::command]
pub(crate) async fn get_terminal_submission_recovery(
    app: AppHandle,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    agent_session_id: String,
) -> Result<Vec<crate::terminal_command::journal::SubmissionIntent>, String> {
    let runtime = agent_runtime.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let home = app
            .path()
            .home_dir()
            .map_err(|_| "TERMINAL_SUBMISSION_JOURNAL_UNAVAILABLE".to_string())?;
        runtime.terminal_submission_recovery(&crate::shellspan_data_dir(&home), &agent_session_id)
    })
    .await
    .map_err(|_| "TERMINAL_SUBMISSION_JOURNAL_UNAVAILABLE".to_string())?
}

#[cfg(all(
    feature = "native-input-acceptance",
    debug_assertions,
    target_os = "macos",
    target_arch = "aarch64"
))]
pub(crate) fn terminal_acceptance_directory() -> Result<std::path::PathBuf, String> {
    let directory = std::env::var_os("SHELLSPAN_ACCEPTANCE_EVIDENCE_DIR")
        .map(std::path::PathBuf::from)
        .ok_or("TERMINAL_ACCEPTANCE_DISABLED")?;
    let manifest = std::env::var_os("SHELLSPAN_ACCEPTANCE_FROZEN_MANIFEST")
        .map(std::path::PathBuf::from)
        .ok_or("TERMINAL_ACCEPTANCE_DISABLED")?;
    if std::env::var("SHELLSPAN_ALLOW_FOREGROUND_TESTS").as_deref() != Ok("1")
        || std::env::var("SHELLSPAN_ACCEPTANCE_RAW_PTY").as_deref() != Ok("1")
        || !directory.is_absolute()
        || manifest.parent() != Some(directory.as_path())
        || std::env::var_os("SHELLSPAN_DATA_DIR") != Some(directory.join("data").into_os_string())
        || std::env::var_os("SHELLSPAN_LOCAL_HOME") != Some(directory.join("home").into_os_string())
    {
        return Err("TERMINAL_ACCEPTANCE_DISABLED".into());
    }
    Ok(directory)
}

#[tauri::command]
pub(crate) async fn run_terminal_acceptance_command(
    app: AppHandle,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    agent_session_id: String,
    call_id: String,
    source_kind: String,
    tool_argument: Option<String>,
) -> Result<serde_json::Value, String> {
    let _ = &app;
    #[cfg(all(windows, debug_assertions, feature = "native-input-acceptance"))]
    {
        let evidence = windows_sandbox_acceptance_directory(&app)?;
        return agent_runtime
            .windows_sandbox_acceptance_command(
                &evidence,
                &agent_session_id,
                &call_id,
                &source_kind,
                tool_argument.as_deref(),
            )
            .await;
    }
    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    {
        let directory = terminal_acceptance_directory()?;
        if std::env::var("SHELLSPAN_ACCEPTANCE_SUBMISSION").as_deref() != Ok("1") {
            return Err("TERMINAL_ACCEPTANCE_DISABLED".into());
        }
        agent_runtime
            .terminal_acceptance_run_command(
                &agent_session_id,
                &directory.join("home"),
                &call_id,
                &source_kind,
                tool_argument.as_deref(),
            )
            .await
    }
    #[cfg(not(any(
        all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ),
        all(windows, debug_assertions, feature = "native-input-acceptance")
    )))]
    {
        let _ = (
            agent_runtime,
            agent_session_id,
            call_id,
            source_kind,
            tool_argument,
        );
        Err("TERMINAL_ACCEPTANCE_DISABLED".into())
    }
}

#[tauri::command]
pub(crate) async fn decide_terminal_acceptance_command(
    app: AppHandle,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    input: crate::agent_runtime::AgentToolDecisionInput,
    approve: bool,
) -> Result<serde_json::Value, String> {
    let _ = &app;
    #[cfg(all(windows, debug_assertions, feature = "native-input-acceptance"))]
    {
        windows_sandbox_acceptance_directory(&app)?;
        return agent_runtime
            .windows_sandbox_acceptance_decide(input, approve)
            .await;
    }
    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    {
        let directory = terminal_acceptance_directory()?;
        if std::env::var("SHELLSPAN_ACCEPTANCE_SUBMISSION").as_deref() != Ok("1") {
            return Err("TERMINAL_ACCEPTANCE_DISABLED".into());
        }
        agent_runtime
            .terminal_acceptance_decide_command(&directory.join("home"), input, approve)
            .await
    }
    #[cfg(not(any(
        all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ),
        all(windows, debug_assertions, feature = "native-input-acceptance")
    )))]
    {
        let _ = (agent_runtime, input, approve);
        Err("TERMINAL_ACCEPTANCE_DISABLED".into())
    }
}

#[cfg(all(windows, debug_assertions, feature = "native-input-acceptance"))]
fn windows_sandbox_acceptance_directory(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let evidence = std::env::var_os("SHELLSPAN_ACCEPTANCE_EVIDENCE_DIR")
        .map(std::path::PathBuf::from)
        .ok_or("TERMINAL_ACCEPTANCE_DISABLED")?;
    if app.config().identifier != "com.shellspan.validation.windows-sandbox"
        || std::env::var("SHELLSPAN_ACCEPTANCE_SUBMISSION").as_deref() != Ok("1")
        || !evidence.is_absolute()
        || std::env::var_os("SHELLSPAN_DATA_DIR") != Some(evidence.join("data").into_os_string())
    {
        return Err("TERMINAL_ACCEPTANCE_DISABLED".into());
    }
    Ok(evidence)
}

#[tauri::command]
pub(crate) async fn prepare_terminal_acceptance_raw_command(
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    agent_session_id: String,
    background: bool,
) -> Result<serde_json::Value, String> {
    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    {
        let directory = terminal_acceptance_directory()?;
        if std::env::var("SHELLSPAN_ACCEPTANCE_RAW_PREPARE").as_deref() != Ok("1") {
            return Err("TERMINAL_ACCEPTANCE_DISABLED".into());
        }
        let runtime = agent_runtime.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            runtime.terminal_acceptance_prepare_raw(
                &agent_session_id,
                &directory.join("home"),
                &directory.join("data"),
                background,
            )
        })
        .await
        .map_err(|_| "TERMINAL_ACCEPTANCE_PREPARATION_UNAVAILABLE".to_string())?
    }
    #[cfg(not(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    )))]
    {
        let _ = (agent_runtime, agent_session_id, background);
        Err("TERMINAL_ACCEPTANCE_DISABLED".into())
    }
}

#[tauri::command]
pub(crate) async fn get_terminal_acceptance_raw_output(
    app: AppHandle,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    session_id: String,
) -> Result<serde_json::Value, String> {
    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    {
        terminal_acceptance_directory()?;
        let runtime = agent_runtime.inner().clone();
        let store = app
            .config()
            .app
            .windows
            .iter()
            .find(|window| window.label == "main")
            .and_then(|window| window.data_store_identifier);
        tauri::async_runtime::spawn_blocking(move || {
            let mut value =
                serde_json::to_value(runtime.terminal_acceptance_raw_output(&session_id)?)
                    .map_err(|_| "TERMINAL_ACCEPTANCE_CAPTURE_UNAVAILABLE".to_string())?;
            value["dataStoreIdentifier"] = serde_json::to_value(store)
                .map_err(|_| "TERMINAL_ACCEPTANCE_CAPTURE_UNAVAILABLE".to_string())?;
            Ok(value)
        })
        .await
        .map_err(|_| "TERMINAL_ACCEPTANCE_CAPTURE_UNAVAILABLE".to_string())?
    }
    #[cfg(not(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    )))]
    {
        let _ = (app, agent_runtime, session_id);
        Err("TERMINAL_ACCEPTANCE_DISABLED".into())
    }
}

#[tauri::command]
pub(crate) async fn control_terminal_acceptance_input_lease(
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    agent_session_id: String,
    release: bool,
) -> Result<serde_json::Value, String> {
    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    {
        let directory = terminal_acceptance_directory()?;
        if std::env::var("SHELLSPAN_ACCEPTANCE_INPUT_LEASE").as_deref() != Ok("1") {
            return Err("TERMINAL_ACCEPTANCE_DISABLED".into());
        }
        let runtime = agent_runtime.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            runtime.terminal_acceptance_input_lease(
                &agent_session_id,
                &directory.join("home"),
                release,
            )
        })
        .await
        .map_err(|_| "TERMINAL_ACCEPTANCE_LEASE_UNAVAILABLE".to_string())?
    }
    #[cfg(not(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    )))]
    {
        let _ = (agent_runtime, agent_session_id, release);
        Err("TERMINAL_ACCEPTANCE_DISABLED".into())
    }
}

#[tauri::command]
pub(crate) fn cancel_pending_ssh_connection(
    state: State<'_, SessionManager>,
    session_id: String,
) -> Result<bool, String> {
    let cancelled = state.cancel_pending_ssh(&session_id)?;
    if cancelled {
        info!("Cancelled pending SSH connection session_id={session_id}");
    }
    Ok(cancelled)
}

#[tauri::command]
pub(crate) async fn close_session(
    state: State<'_, SessionManager>,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    session_id: String,
) -> Result<(), String> {
    info!("Closing SSH session session_id={session_id}");
    let result = agent_runtime.close_terminal(&state, &session_id).await;
    if let Err(error) = &result {
        warn!("Failed to close SSH session session_id={session_id}: {error}");
    }
    result
}

#[tauri::command]
pub(crate) async fn request_app_restart(
    app: AppHandle,
    forwards_state: State<'_, crate::port_forward::PortForwardManager>,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    sessions: State<'_, SessionManager>,
) -> Result<(), String> {
    info!("Requesting application restart");
    if let Some(adapter) = app.try_state::<crate::petdex::PetdexAdapter>() {
        adapter.shutdown_messages().await;
    }
    if let Err(error) = forwards_state.cancel_all() {
        warn!("Failed to cancel port forwards before restart: {error}");
    }
    if let Err(error) = agent_runtime.prepare_for_shutdown(&sessions) {
        warn!("Failed to persist Agent runtime tasks before restart: {error}");
    }
    app.request_restart();
    Ok(())
}

#[tauri::command]
pub(crate) async fn request_app_exit(
    app: AppHandle,
    forwards_state: State<'_, crate::port_forward::PortForwardManager>,
    agent_runtime: State<'_, crate::agent_runtime::AgentRuntime>,
    sessions: State<'_, SessionManager>,
) -> Result<(), String> {
    info!("Requesting application exit");
    if let Some(adapter) = app.try_state::<crate::petdex::PetdexAdapter>() {
        adapter.shutdown_messages().await;
    }
    if let Err(error) = forwards_state.cancel_all() {
        warn!("Failed to cancel port forwards before exit: {error}");
    }
    if let Err(error) = agent_runtime.prepare_for_shutdown(&sessions) {
        warn!("Failed to persist Agent runtime tasks before exit: {error}");
    }
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub(crate) async fn list_remote_directory(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    db: State<'_, Database>,
    orphans: State<'_, SftpOrphanRegistry>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
    mut request: RemoteDirectoryRequest,
    pool: State<'_, SftpPool>,
    cache: State<'_, RemoteIdentityCache>,
    directory_requests: State<'_, DirectoryRequestRegistry>,
) -> Result<RemoteDirectoryListing, RemoteFsError> {
    let superseded = directory_requests
        .register(&request.request_key, request.request_id)
        .map_err(|message| RemoteFsError::Other { message })?;
    let requested_path = request.path.clone().unwrap_or_else(|| ".".to_string());
    debug!(
        "Listing remote directory path={} {}",
        requested_path,
        summarize_remote_connection_request(&request.connection)
    );
    let credentials = credentials.inner().clone();
    let db = db.inner().clone();
    let orphans = orphans.inner().clone();
    let transfer_limiter = transfer_limiter.inner().clone();
    let pool = pool.inner().clone();
    let cache = cache.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let prompt_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        let cleanup_connection = request.connection.clone();
        let prompt_superseded = superseded.clone();
        let listing = crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-list-{}", uuid::Uuid::new_v4()),
            move || prompt_superseded.load(std::sync::atomic::Ordering::SeqCst),
            || {
                list_remote_directory_blocking(
                    request,
                    Some(&pool),
                    Some(&cache),
                    Some(&known_hosts),
                    Some(&orphans),
                    &superseded,
                )
            },
        )?;
        schedule_orphan_cleanup(
            db,
            orphans,
            transfer_limiter,
            cleanup_connection,
            Some(known_hosts),
        );
        Ok(listing)
    })
    .await
    .map_err(|error| RemoteFsError::Other {
        message: format!("failed to join directory listing task: {error}"),
    })?;
    match &result {
        Ok(listing) => {
            debug!(
                "Listed remote directory path={} entries={}",
                listing.path,
                listing.entries.len()
            );
        }
        Err(RemoteFsError::Other { message })
            if message.as_str() == DIRECTORY_REQUEST_SUPERSEDED_MESSAGE =>
        {
            debug!("Skipped superseded remote directory request path={requested_path}");
        }
        Err(error) => {
            error!("List remote directory failed path={requested_path}: {error:?}");
        }
    }
    result
}

#[tauri::command]
pub(crate) fn supersede_remote_directory_request(
    directory_requests: State<'_, DirectoryRequestRegistry>,
    request_key: String,
    request_id: u64,
) -> Result<(), String> {
    // Local and remote loads share one pane generation in the frontend. A
    // local load has no Rust-side SFTP work of its own, but it still needs to
    // advance the backend watermark so an older remote request releases the
    // pooled connection as soon as possible.
    drop(directory_requests.register(&request_key, request_id)?);
    Ok(())
}

#[tauri::command]
pub(crate) async fn resolve_remote_entry_owners(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut request: RemoteEntryOwnersRequest,
    pool: State<'_, SftpPool>,
    cache: State<'_, RemoteIdentityCache>,
    directory_requests: State<'_, DirectoryRequestRegistry>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
) -> Result<RemoteEntryOwners, RemoteFsError> {
    let superseded = directory_requests
        .register(&request.request_key, request.request_id)
        .map_err(|message| RemoteFsError::Other { message })?;
    if let Some(cached) =
        crate::remote_fs::resolve_cached_remote_entry_owners(&request, Some(cache.inner()))
    {
        return Ok(cached);
    }
    let host_key = SftpTransferLimiter::host_bucket_key(&request.connection);
    let permit = transfer_limiter
        .acquire_interactive(
            &host_key,
            Some(&superseded),
            DIRECTORY_REQUEST_SUPERSEDED_MESSAGE,
        )
        .await
        .map_err(|message| RemoteFsError::Other { message })?;
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    let cache = cache.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let prompt_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        let prompt_superseded = superseded.clone();
        crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-owners-{}", uuid::Uuid::new_v4()),
            move || prompt_superseded.load(std::sync::atomic::Ordering::SeqCst),
            || {
                resolve_remote_entry_owners_blocking(
                    request,
                    Some(&pool),
                    Some(&cache),
                    Some(&known_hosts),
                    &superseded,
                )
            },
        )
    })
    .await
    .map_err(|error| RemoteFsError::Other {
        message: format!("failed to join owner lookup task: {error}"),
    })?
}

#[tauri::command]
pub(crate) async fn warm_remote_connection(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    db: State<'_, Database>,
    orphans: State<'_, SftpOrphanRegistry>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
    mut request: RemoteConnectionRequest,
    pool: State<'_, SftpPool>,
) -> Result<(), RemoteFsError> {
    let credentials = credentials.inner().clone();
    let db = db.inner().clone();
    let orphans = orphans.inner().clone();
    let transfer_limiter = transfer_limiter.inner().clone();
    let pool = pool.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        resolve_keychain_key_for_remote(&credentials, &mut request)
            .map_err(|message| RemoteFsError::Other { message })?;
        let cleanup_connection = request.clone();
        crate::connection::interactive_auth::with_prompt_scope(
            app,
            format!("sftp-connect-{}", uuid::Uuid::new_v4()),
            || false,
            || warm_remote_connection_blocking(request, Some(&pool), Some(&known_hosts)),
        )?;
        schedule_orphan_cleanup(
            db,
            orphans,
            transfer_limiter,
            cleanup_connection,
            Some(known_hosts),
        );
        Ok(())
    })
    .await
    .map_err(|error| RemoteFsError::Other {
        message: format!("failed to join warm-up task: {error}"),
    })?
}

#[tauri::command]
pub(crate) async fn create_remote_entry(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut request: CreateRemoteEntryRequest,
    pool: State<'_, SftpPool>,
) -> Result<(), RemoteFsError> {
    info!(
        "Creating remote entry parent_path={} name={} kind={:?} {}",
        request.parent_path,
        request.name,
        request.kind,
        summarize_remote_connection_request(&request.connection)
    );
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let prompt_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-create-{}", uuid::Uuid::new_v4()),
            || false,
            || create_remote_entry_blocking(request, Some(&pool), Some(&known_hosts)),
        )
    })
    .await
    .map_err(|error| RemoteFsError::Other {
        message: format!("failed to join create entry task: {error}"),
    })?;
    if let Err(error) = &result {
        error!("Create remote entry failed: {error:?}");
    } else {
        info!("Created remote entry successfully");
    }
    result
}

#[tauri::command]
pub(crate) async fn rename_remote_path(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut request: RenameRemotePathRequest,
    pool: State<'_, SftpPool>,
) -> Result<(), RemoteFsError> {
    info!(
        "Renaming remote path path={} new_name={} {}",
        request.path,
        request.new_name,
        summarize_remote_connection_request(&request.connection)
    );
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let prompt_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-rename-{}", uuid::Uuid::new_v4()),
            || false,
            || rename_remote_path_blocking(request, Some(&pool), Some(&known_hosts)),
        )
    })
    .await
    .map_err(|error| RemoteFsError::Other {
        message: format!("failed to join rename task: {error}"),
    })?;
    if let Err(error) = &result {
        error!("Rename remote path failed: {error:?}");
    } else {
        info!("Renamed remote path successfully");
    }
    result
}

#[tauri::command]
pub(crate) async fn delete_remote_path(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    deletes: State<'_, DeleteCancellationRegistry>,
    mut request: DeleteRemotePathRequest,
    pool: State<'_, SftpPool>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
) -> Result<(), RemoteFsError> {
    info!(
        "Deleting remote paths operation_id={} paths={:?} {}",
        request.operation_id,
        request.paths,
        summarize_remote_connection_request(&request.connection)
    );
    let cancel_flag = deletes
        .register(request.operation_id.clone())
        .map_err(|message| RemoteFsError::Other { message })?;
    let operation_id = request.operation_id.clone();
    let host_key = SftpTransferLimiter::host_bucket_key(&request.connection);
    let permit = match transfer_limiter
        .acquire(&host_key, Some(&cancel_flag), "delete cancelled")
        .await
    {
        Ok(permit) => permit,
        Err(message) => {
            let _ = deletes.remove_if_current(&operation_id, &cancel_flag);
            return Err(RemoteFsError::Other { message });
        }
    };
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    let task_cancel_flag = cancel_flag.clone();
    let prompt_app = app.clone();
    let prompt_cancel_flag = cancel_flag.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-delete-{}", uuid::Uuid::new_v4()),
            move || prompt_cancel_flag.load(std::sync::atomic::Ordering::SeqCst),
            || delete_remote_path_blocking(app, request, task_cancel_flag, Some(&pool)),
        )
    })
    .await;
    // Remove the registry entry before propagating a JoinError so the
    // operation id does not leak on task failure.
    let _ = deletes.remove_if_current(&operation_id, &cancel_flag);
    let result = result.map_err(|error| RemoteFsError::Other {
        message: format!("failed to join delete task: {error}"),
    })?;
    if let Err(error) = &result {
        warn!("Delete remote path failed operation_id={operation_id}: {error:?}");
    } else {
        info!("Deleted remote path operation_id={operation_id}");
    }
    result
}

fn is_cancelled_transfer_message(message: &str) -> bool {
    matches!(
        message,
        "upload cancelled" | "download cancelled" | "remote copy cancelled"
    )
}

fn petdex_sftp_result(result: &Result<(), RemoteFsError>) -> crate::petdex::ActivityPhase {
    use crate::petdex::ActivityPhase;
    match result {
        Ok(()) => ActivityPhase::Succeeded,
        Err(RemoteFsError::Other { message }) if is_cancelled_transfer_message(message) => {
            ActivityPhase::Cancelled
        }
        Err(_) => ActivityPhase::Failed,
    }
}

fn petdex_sftp_batch_result(
    result: &Result<TransferBatchResult, RemoteFsError>,
) -> crate::petdex::ActivityPhase {
    use crate::petdex::ActivityPhase;
    match result {
        Ok(batch)
            if batch.items.iter().any(|item| {
                item.error
                    .as_deref()
                    .is_some_and(|message| !is_cancelled_transfer_message(message))
            }) =>
        {
            ActivityPhase::Failed
        }
        Ok(batch)
            if batch.items.iter().any(|item| {
                item.error
                    .as_deref()
                    .is_some_and(is_cancelled_transfer_message)
            }) =>
        {
            ActivityPhase::Cancelled
        }
        Ok(_) => ActivityPhase::Succeeded,
        Err(RemoteFsError::Other { message }) if is_cancelled_transfer_message(message) => {
            ActivityPhase::Cancelled
        }
        Err(_) => ActivityPhase::Failed,
    }
}

#[tauri::command]
pub(crate) async fn copy_remote_path(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    db: State<'_, Database>,
    orphans: State<'_, SftpOrphanRegistry>,
    copies: State<'_, RemoteCopyCancellationRegistry>,
    mut request: CopyRemotePathRequest,
    pool: State<'_, SftpPool>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
) -> Result<(), RemoteFsError> {
    info!(
        "Copying remote path operation_id={} source_path={} destination_directory={} {}",
        request.operation_id,
        request.source_path,
        request.destination_directory,
        summarize_remote_connection_request(&request.connection)
    );
    let operation_id = request.operation_id.clone();
    let credentials = credentials.inner().clone();
    let db = db.inner().clone();
    let orphans = orphans.inner().clone();
    let pool = pool.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let cancel_flag = copies
        .register(request.operation_id.clone())
        .map_err(|message| RemoteFsError::Other { message })?;
    let host_key = SftpTransferLimiter::host_bucket_key(&request.connection);
    let permit = match transfer_limiter
        .acquire(&host_key, Some(&cancel_flag), "remote copy cancelled")
        .await
    {
        Ok(permit) => permit,
        Err(message) => {
            let _ = copies.remove_if_current(&operation_id, &cancel_flag);
            return Err(RemoteFsError::Other { message });
        }
    };
    let task_cancel_flag = cancel_flag.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        let orphan_context = SftpOrphanContext::new(db, orphans, &request.connection);
        let mut activity = crate::petdex::ActivityGuard::start_owned(
            &app,
            crate::petdex::ActivitySource::Sftp,
            crate::petdex::ActivityPhase::Running,
            pool.activity_owner(&request.connection),
            crate::petdex::types::ActivityKind::Copy,
        );
        activity.details(|details| details.file(&request.source_path));
        let prompt_app = app.clone();
        let prompt_cancel_flag = task_cancel_flag.clone();
        let result = crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-copy-{}", uuid::Uuid::new_v4()),
            move || prompt_cancel_flag.load(std::sync::atomic::Ordering::SeqCst),
            || {
                crate::remote_fs::copy_remote_path_blocking_with_orphans(
                    request,
                    task_cancel_flag,
                    Some(&pool),
                    Some(&known_hosts),
                    &orphan_context,
                )
            },
        );
        activity.transition(petdex_sftp_result(&result));
        result
    })
    .await;
    // Remove the registry entry before propagating a JoinError so the
    // operation id does not leak on task failure.
    let _ = copies.remove_if_current(&operation_id, &cancel_flag);
    let result = result.map_err(|error| RemoteFsError::Other {
        message: format!("failed to join copy task: {error}"),
    })?;
    if let Err(error) = &result {
        error!("Copy remote path failed: {error:?}");
    } else {
        info!("Copied remote path successfully");
    }
    result
}

#[tauri::command]
pub(crate) async fn copy_remote_to_remote(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    db: State<'_, Database>,
    orphans: State<'_, SftpOrphanRegistry>,
    copies: State<'_, RemoteCopyCancellationRegistry>,
    mut request: CopyRemoteToRemoteRequest,
    pool: State<'_, SftpPool>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
) -> Result<TransferBatchResult, RemoteFsError> {
    let operation_id = request.operation_id.clone();
    let credentials = credentials.inner().clone();
    let db = db.inner().clone();
    let orphans = orphans.inner().clone();
    let pool = pool.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let cancel_flag = copies
        .register(request.operation_id.clone())
        .map_err(|message| RemoteFsError::Other { message })?;
    let source_host_key = SftpTransferLimiter::host_bucket_key(&request.source_connection);
    let destination_host_key =
        SftpTransferLimiter::host_bucket_key(&request.destination_connection);
    let permit = match transfer_limiter
        .acquire_pair(
            &source_host_key,
            &destination_host_key,
            Some(&cancel_flag),
            "remote copy cancelled",
        )
        .await
    {
        Ok(permit) => permit,
        Err(message) => {
            let _ = copies.remove_if_current(&operation_id, &cancel_flag);
            return Err(RemoteFsError::Other { message });
        }
    };
    let task_cancel_flag = cancel_flag.clone();
    let worker_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        resolve_keychain_key_for_remote(&credentials, &mut request.source_connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        resolve_keychain_key_for_remote(&credentials, &mut request.destination_connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        let orphan_context = SftpOrphanContext::new(db, orphans, &request.destination_connection);
        let mut activity = crate::petdex::ActivityGuard::start_owned(
            &app,
            crate::petdex::ActivitySource::Sftp,
            crate::petdex::ActivityPhase::Running,
            petdex_cross_copy_owner(&pool, &request),
            crate::petdex::types::ActivityKind::CrossCopy,
        );
        activity.details(|details| {
            if request.source_paths.len() == 1 {
                details.file(&request.source_paths[0]);
            }
        });
        let prompt_app = app.clone();
        let prompt_cancel_flag = task_cancel_flag.clone();
        let result = crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-cross-copy-{}", uuid::Uuid::new_v4()),
            move || prompt_cancel_flag.load(std::sync::atomic::Ordering::SeqCst),
            || {
                crate::remote_fs::copy_remote_to_remote_blocking_with_orphans(
                    worker_app,
                    request,
                    task_cancel_flag,
                    Some(&pool),
                    Some(&known_hosts),
                    &orphan_context,
                )
            },
        );
        activity.transition(petdex_sftp_batch_result(&result));
        result
    })
    .await;
    // Remove the registry entry before propagating a JoinError so the
    // operation id does not leak on task failure.
    let _ = copies.remove_if_current(&operation_id, &cancel_flag);
    let result = result.map_err(|error| RemoteFsError::Other {
        message: format!("failed to join remote transfer task: {error}"),
    })?;
    if let Err(error) = &result {
        error!("Copy remote to remote failed: {error:?}");
    }
    result
}

fn petdex_cross_copy_owner(
    pool: &SftpPool,
    request: &CopyRemoteToRemoteRequest,
) -> crate::petdex::types::ActivityOwner {
    pool.activity_owner(&request.destination_connection)
}

#[tauri::command]
pub(crate) fn cancel_remote_copy(
    copies: State<'_, RemoteCopyCancellationRegistry>,
    operation_id: String,
) -> Result<(), String> {
    info!("Cancelling remote copy operation_id={operation_id}");
    copies.cancel(&operation_id)
}

#[tauri::command]
pub(crate) async fn upload_local_paths(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    db: State<'_, Database>,
    orphans: State<'_, SftpOrphanRegistry>,
    uploads: State<'_, UploadCancellationRegistry>,
    mut request: UploadLocalPathsRequest,
    pool: State<'_, SftpPool>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
) -> Result<TransferBatchResult, RemoteFsError> {
    info!(
        "Uploading local paths operation_id={} count={} destination_directory={} {}",
        request.operation_id,
        request.local_paths.len(),
        request.destination_directory,
        summarize_remote_connection_request(&request.connection)
    );
    let cancel_flag = uploads
        .register(request.operation_id.clone())
        .map_err(|message| RemoteFsError::Other { message })?;
    let operation_id = request.operation_id.clone();
    let host_key = SftpTransferLimiter::host_bucket_key(&request.connection);
    let permit = match transfer_limiter
        .acquire(&host_key, Some(&cancel_flag), "upload cancelled")
        .await
    {
        Ok(permit) => permit,
        Err(message) => {
            let _ = uploads.remove_if_current(&operation_id, &cancel_flag);
            return Err(RemoteFsError::Other { message });
        }
    };
    let credentials = credentials.inner().clone();
    let db = db.inner().clone();
    let orphans = orphans.inner().clone();
    let pool = pool.inner().clone();
    let task_cancel_flag = cancel_flag.clone();
    let worker_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        let orphan_context = SftpOrphanContext::new(db, orphans, &request.connection);
        let mut activity = crate::petdex::ActivityGuard::start_owned(
            &app,
            crate::petdex::ActivitySource::Sftp,
            crate::petdex::ActivityPhase::Running,
            pool.activity_owner(&request.connection),
            crate::petdex::types::ActivityKind::Upload,
        );
        activity.details(|details| {
            if request.local_paths.len() == 1 {
                details.file(&request.local_paths[0]);
            }
        });
        let prompt_app = app.clone();
        let prompt_cancel_flag = task_cancel_flag.clone();
        let result = crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-upload-{}", uuid::Uuid::new_v4()),
            move || prompt_cancel_flag.load(std::sync::atomic::Ordering::SeqCst),
            || {
                crate::remote_fs::upload_local_paths_blocking_with_orphans(
                    worker_app,
                    request,
                    task_cancel_flag,
                    Some(&pool),
                    &orphan_context,
                )
            },
        );
        activity.transition(petdex_sftp_batch_result(&result));
        result
    })
    .await;
    // Remove the registry entry before propagating a JoinError so the
    // operation id does not leak on task failure.
    let _ = uploads.remove_if_current(&operation_id, &cancel_flag);
    let result = result.map_err(|error| RemoteFsError::Other {
        message: format!("failed to join upload task: {error}"),
    })?;
    match &result {
        Err(error) => warn!("Upload failed operation_id={operation_id}: {error:?}"),
        Ok(batch) if batch.items.iter().any(|item| item.error.is_some()) => {
            warn!("Upload partially failed operation_id={operation_id}: {batch:?}");
        }
        Ok(_) => info!("Upload completed operation_id={operation_id}"),
    }
    result
}

#[tauri::command]
pub(crate) async fn copy_local_paths(request: CopyLocalPathsRequest) -> Result<(), String> {
    info!(
        "Copying local paths operation_id={} count={} destination_directory={}",
        request.operation_id,
        request.source_paths.len(),
        request.destination_directory,
    );
    let operation_id = request.operation_id.clone();
    let result =
        tauri::async_runtime::spawn_blocking(move || crate::copy_local_paths_blocking(request))
            .await
            .map_err(|error| format!("failed to join copy local paths task: {error}"))?;
    if let Err(error) = &result {
        warn!("Copy local paths failed operation_id={operation_id}: {error}");
    } else {
        info!("Copy local paths completed operation_id={operation_id}");
    }
    result
}

#[tauri::command]
pub(crate) async fn create_local_entry(
    directory: String,
    name: String,
    kind: CreateRemoteEntryKind,
) -> Result<String, String> {
    info!("Creating local entry directory={directory} name={name} kind={kind:?}");
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::create_local_entry_blocking(directory, name, kind)
    })
    .await
    .map_err(|error| format!("failed to join create local entry task: {error}"))?;
    if let Err(error) = &result {
        warn!("Create local entry failed: {error}");
    }
    result
}

#[tauri::command]
pub(crate) async fn rename_local_path(path: String, new_name: String) -> Result<(), String> {
    info!("Renaming local path path={path} new_name={new_name}");
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::rename_local_path_blocking(path, new_name)
    })
    .await
    .map_err(|error| format!("failed to join rename local path task: {error}"))?;
    if let Err(error) = &result {
        warn!("Rename local path failed: {error}");
    }
    result
}

#[tauri::command]
pub(crate) async fn paste_local_paths(
    source_paths: Vec<String>,
    destination_directory: String,
    copy_suffix: String,
) -> Result<Vec<String>, String> {
    info!(
        "Pasting local paths count={} destination_directory={destination_directory}",
        source_paths.len()
    );
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::paste_local_paths_blocking(source_paths, destination_directory, copy_suffix)
    })
    .await
    .map_err(|error| format!("failed to join paste local paths task: {error}"))?;
    if let Err(error) = &result {
        warn!("Paste local paths failed: {error}");
    }
    result
}

#[tauri::command]
pub(crate) async fn trash_local_paths(paths: Vec<String>) -> Result<(), String> {
    info!("Trashing local paths count={}", paths.len());
    let result =
        tauri::async_runtime::spawn_blocking(move || crate::trash_local_paths_blocking(paths))
            .await
            .map_err(|error| format!("failed to join trash local paths task: {error}"))?;
    if let Err(error) = &result {
        warn!("Trash local paths failed: {error}");
    }
    result
}

#[tauri::command]
pub(crate) fn cancel_upload(
    uploads: State<'_, UploadCancellationRegistry>,
    operation_id: String,
) -> Result<(), String> {
    info!("Cancelling upload operation_id={operation_id}");
    uploads.cancel(&operation_id)
}

#[tauri::command]
pub(crate) fn cancel_delete(
    deletes: State<'_, DeleteCancellationRegistry>,
    operation_id: String,
) -> Result<(), String> {
    info!("Cancelling delete operation_id={operation_id}");
    deletes.cancel(&operation_id)
}

#[tauri::command]
pub(crate) async fn download_remote_paths(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    downloads: State<'_, DownloadCancellationRegistry>,
    mut request: DownloadRemotePathsRequest,
    pool: State<'_, SftpPool>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
) -> Result<TransferBatchResult, RemoteFsError> {
    info!(
        "Downloading remote paths operation_id={} count={} destination_directory={} {}",
        request.operation_id,
        request.remote_paths.len(),
        request.destination_directory,
        summarize_remote_connection_request(&request.connection)
    );
    let cancel_flag = downloads
        .register(request.operation_id.clone())
        .map_err(|message| RemoteFsError::Other { message })?;
    let operation_id = request.operation_id.clone();
    let host_key = SftpTransferLimiter::host_bucket_key(&request.connection);
    let permit = match transfer_limiter
        .acquire(&host_key, Some(&cancel_flag), "download cancelled")
        .await
    {
        Ok(permit) => permit,
        Err(message) => {
            let _ = downloads.remove_if_current(&operation_id, &cancel_flag);
            return Err(RemoteFsError::Other { message });
        }
    };
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    let task_cancel_flag = cancel_flag.clone();
    let worker_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        let mut activity = crate::petdex::ActivityGuard::start_owned(
            &app,
            crate::petdex::ActivitySource::Sftp,
            crate::petdex::ActivityPhase::Running,
            pool.activity_owner(&request.connection),
            crate::petdex::types::ActivityKind::Download,
        );
        activity.details(|details| {
            if request.remote_paths.len() == 1 {
                details.file(&request.remote_paths[0]);
            }
        });
        let prompt_app = app.clone();
        let prompt_cancel_flag = task_cancel_flag.clone();
        let result = crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-download-{}", uuid::Uuid::new_v4()),
            move || prompt_cancel_flag.load(std::sync::atomic::Ordering::SeqCst),
            || download_remote_paths_blocking(worker_app, request, task_cancel_flag, Some(&pool)),
        );
        activity.transition(petdex_sftp_batch_result(&result));
        result
    })
    .await;
    // Remove the registry entry before propagating a JoinError so the
    // operation id does not leak on task failure.
    let _ = downloads.remove_if_current(&operation_id, &cancel_flag);
    let result = result.map_err(|error| RemoteFsError::Other {
        message: format!("failed to join download task: {error}"),
    })?;
    match &result {
        Err(error) => warn!("Download failed operation_id={operation_id}: {error:?}"),
        Ok(batch) if batch.items.iter().any(|item| item.error.is_some()) => {
            warn!("Download partially failed operation_id={operation_id}: {batch:?}");
        }
        Ok(_) => info!("Download completed operation_id={operation_id}"),
    }
    result
}

#[tauri::command]
pub(crate) fn cancel_download(
    downloads: State<'_, DownloadCancellationRegistry>,
    operation_id: String,
) -> Result<(), String> {
    info!("Cancelling download operation_id={operation_id}");
    downloads.cancel(&operation_id)
}

#[tauri::command]
pub(crate) async fn disconnect_sftp(
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut request: RemoteConnectionRequest,
    pool: State<'_, SftpPool>,
) -> Result<(), RemoteFsError> {
    info!(
        "Disconnecting pooled SFTP connection {}",
        summarize_remote_connection_request(&request)
    );
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if request.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
            crate::system_ssh::sftp::invalidate_pooled_system_sftp(&request);
            return Ok(());
        }
        // The pool key hashes the resolved credentials, so keychain references
        // must be resolved here exactly as the connecting commands do.
        resolve_keychain_key_for_remote(&credentials, &mut request)
            .map_err(|message| RemoteFsError::Other { message })?;
        pool.invalidate(&request);
        Ok::<(), RemoteFsError>(())
    })
    .await
    .map_err(|error| RemoteFsError::Other {
        message: format!("failed to join disconnect task: {error}"),
    })?
}

#[tauri::command]
pub(crate) fn open_path(path: String) -> Result<(), String> {
    let path = std::path::Path::new(&path);
    if !path.is_absolute() {
        return Err("path must be absolute".into());
    }
    if !path.exists() {
        return Err(format!("path does not exist: {}", path.display()));
    }
    let canonical = path
        .canonicalize()
        .map_err(|error| format!("failed to canonicalize path: {error}"))?;

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&canonical)
            .spawn()
            .map_err(|error| format!("failed to open path: {error}"))?;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;

        let path = portable_local_path(&canonical);
        let path_wide = std::ffi::OsStr::new(&path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let verb = "open\0".encode_utf16().collect::<Vec<_>>();
        // ShellExecute uses the file association chosen by the operating system.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                path_wide.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            )
        };
        if result as isize <= 32 {
            return Err(format!(
                "failed to open path with default app: shell error {}",
                result as isize
            ));
        }
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&canonical)
            .spawn()
            .map_err(|error| format!("failed to open path: {error}"))?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn reveal_path(path: String) -> Result<(), String> {
    let path = std::path::Path::new(&path);
    if !path.is_absolute() {
        return Err("path must be absolute".into());
    }
    if !path.exists() {
        return Err(format!("path does not exist: {}", path.display()));
    }
    // Resolve the directory while keeping the selected entry, including symlinks.
    let canonical = match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => parent.canonicalize().map(|parent| parent.join(name)),
        _ => path.canonicalize(),
    }
    .map_err(|error| format!("failed to canonicalize path: {error}"))?;

    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg("-R")
        .arg(&canonical)
        .spawn()
        .map_err(|error| format!("failed to reveal path: {error}"))?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        std::process::Command::new("explorer.exe")
            .raw_arg(explorer_select_argument(&canonical))
            .spawn()
            .map_err(|error| format!("failed to reveal path: {error}"))?;
    }

    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open")
        .arg(if canonical.is_dir() {
            &canonical
        } else {
            canonical.parent().unwrap_or(&canonical)
        })
        .spawn()
        .map_err(|error| format!("failed to reveal path: {error}"))?;

    Ok(())
}

#[cfg(target_os = "windows")]
fn explorer_select_argument(path: &std::path::Path) -> String {
    // Explorer parses /select,<path> as one command-line argument. Keep the
    // Windows separators and quote the path so spaces remain part of it.
    let path = portable_local_path(path).replace('/', "\\");
    format!("/select,\"{path}\"")
}

#[tauri::command]
pub(crate) async fn pick_local_files() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let paths = rfd::FileDialog::new()
            .set_title("选择要上传的文件")
            .pick_files()
            .unwrap_or_default()
            .into_iter()
            .map(|path| portable_local_path(&path))
            .collect::<Vec<_>>();
        Ok(paths)
    })
    .await
    .map_err(|error| format!("failed to run file dialog: {error}"))?
}

#[tauri::command]
pub(crate) async fn pick_local_folder(title: Option<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = rfd::FileDialog::new()
            .set_title(title.unwrap_or_else(|| "选择文件夹".to_string()))
            .pick_folder()
            .map(|path| portable_local_path(&path));
        Ok(path.into_iter().collect())
    })
    .await
    .map_err(|error| format!("failed to run folder dialog: {error}"))?
}

#[tauri::command]
pub(crate) async fn pick_private_key_file() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let path = rfd::FileDialog::new()
            .set_title("选择私钥文件")
            .pick_file()
            .map(|path| portable_local_path(&path));
        Ok(path)
    })
    .await
    .map_err(|error| format!("failed to run key file dialog: {error}"))?
}

const PROFILE_AVATAR_MAX_INPUT_BYTES: u64 = 20 * 1024 * 1024;
const PROFILE_AVATAR_SIZE: u32 = 256;

/// Normalizes an untrusted avatar image into a centered square PNG data URL so
/// the stored preference is bounded and safe to render directly.
pub(crate) fn process_profile_avatar(bytes: &[u8]) -> Result<String, String> {
    let raster = image::load_from_memory(bytes)
        .map_err(|error| format!("failed to decode avatar image: {error}"))?;
    let (width, height) = (raster.width(), raster.height());
    let side = width.min(height);
    let left = (width - side) / 2;
    let top = (height - side) / 2;
    let square = raster
        .crop_imm(left, top, side, side)
        .resize_exact(
            PROFILE_AVATAR_SIZE,
            PROFILE_AVATAR_SIZE,
            image::imageops::FilterType::Triangle,
        )
        .to_rgba8();
    let mut output = std::io::Cursor::new(Vec::new());
    square
        .write_to(&mut output, image::ImageFormat::Png)
        .map_err(|error| format!("failed to encode avatar image: {error}"))?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(output.into_inner());
    Ok(format!("data:image/png;base64,{encoded}"))
}

#[tauri::command]
pub(crate) async fn pick_profile_avatar() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let path = rfd::FileDialog::new()
            .set_title("选择头像图片")
            .add_filter("图片", &["png", "jpg", "jpeg", "webp", "gif"])
            .pick_file();
        let Some(path) = path else {
            return Ok(None);
        };
        let metadata = std::fs::metadata(&path)
            .map_err(|error| format!("failed to read avatar file metadata: {error}"))?;
        if metadata.len() > PROFILE_AVATAR_MAX_INPUT_BYTES {
            return Err("avatar image exceeds the 20 MB size limit".to_string());
        }
        let bytes =
            std::fs::read(&path).map_err(|error| format!("failed to read avatar file: {error}"))?;
        process_profile_avatar(&bytes).map(Some)
    })
    .await
    .map_err(|error| format!("failed to run avatar file dialog: {error}"))?
}

#[tauri::command]
pub(crate) async fn open_remote_file(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut request: OpenRemoteFileRequest,
    pool: State<'_, SftpPool>,
    remote_file_reads: State<'_, RemoteFileReadCancellationRegistry>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
) -> Result<(), RemoteFsError> {
    let operation_id = request.operation_id.clone();
    info!(
        "Opening remote file operation_id={} path={} {}",
        operation_id,
        request.path,
        summarize_remote_connection_request(&request.connection)
    );
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let home = app
        .path()
        .home_dir()
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to resolve ShellSpan home directory: {error}"),
        })?;
    let open_root = crate::storage_layout::StorageLayout::for_home(&home).open_cache_dir();
    let cancel_flag = remote_file_reads
        .register(operation_id.clone())
        .map_err(|message| RemoteFsError::Other { message })?;
    let host_key = SftpTransferLimiter::host_bucket_key(&request.connection);
    let permit = match transfer_limiter
        .acquire_interactive(
            &host_key,
            Some(&cancel_flag),
            REMOTE_FILE_READ_CANCELLED_MESSAGE,
        )
        .await
    {
        Ok(permit) => permit,
        Err(message) => {
            let _ = remote_file_reads.remove(&operation_id, &cancel_flag);
            return Err(RemoteFsError::Other { message });
        }
    };
    let task_cancel_flag = cancel_flag.clone();
    let prompt_app = app.clone();
    let prompt_cancel_flag = cancel_flag.clone();
    let task_result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-open-{}", uuid::Uuid::new_v4()),
            move || prompt_cancel_flag.load(std::sync::atomic::Ordering::SeqCst),
            || {
                open_remote_file_blocking(
                    request,
                    Some(&pool),
                    Some(&known_hosts),
                    &open_root,
                    task_cancel_flag,
                )
            },
        )
    })
    .await;
    let _ = remote_file_reads.remove(&operation_id, &cancel_flag);
    let result = task_result.unwrap_or_else(|error| {
        Err(RemoteFsError::Other {
            message: format!("failed to join open file task: {error}"),
        })
    });
    match &result {
        Err(RemoteFsError::Other { message })
            if message.as_str() == REMOTE_FILE_READ_CANCELLED_MESSAGE =>
        {
            debug!("Cancelled remote file open operation_id={operation_id}");
        }
        Err(error) => {
            error!("Open remote file failed operation_id={operation_id}: {error:?}");
        }
        Ok(()) => {
            info!("Opened remote file successfully operation_id={operation_id}");
        }
    }
    result
}

#[tauri::command]
pub(crate) async fn preview_local_file(path: String) -> Result<tauri::ipc::Response, String> {
    info!("Previewing local file path={path}");
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::local_fs::read_local_file_raw_blocking(path)
    })
    .await
    .map_err(|error| format!("failed to join local file preview task: {error}"))?;
    match &result {
        Ok(response) => {
            info!(
                "Previewed local file path={} size={} is_text={} truncated={}",
                response.path, response.size, response.is_text, response.truncated
            );
        }
        Err(error) => {
            error!("Preview local file failed: {error}");
        }
    }
    result.map(|response| tauri::ipc::Response::new(response.into_ipc_frame()))
}

#[tauri::command]
pub(crate) async fn read_local_file_for_edit(
    path: String,
) -> Result<ReadEditableFileResponse, String> {
    info!("Reading local file for edit path={path}");
    let result =
        tauri::async_runtime::spawn_blocking(move || read_local_file_for_edit_blocking(path))
            .await
            .map_err(|error| format!("failed to join local file edit read task: {error}"))?;
    if let Err(error) = &result {
        error!("Read local file for edit failed: {error}");
    }
    result
}

#[tauri::command]
pub(crate) async fn write_local_file(
    request: WriteLocalFileRequest,
) -> Result<WriteFileResponse, String> {
    info!(
        "Writing local file path={} force={}",
        request.path, request.force
    );
    let result = tauri::async_runtime::spawn_blocking(move || write_local_file_blocking(request))
        .await
        .map_err(|error| format!("failed to join local file write task: {error}"))?;
    match &result {
        Ok(response) => {
            info!(
                "Wrote local file path={} status={} size={}",
                response.path, response.status, response.size
            );
        }
        Err(error) => {
            error!("Write local file failed: {error}");
        }
    }
    result
}

#[tauri::command]
pub(crate) async fn stat_local_file(
    path: String,
    include_hash: Option<bool>,
) -> Result<LocalFileStatResponse, String> {
    let include_hash = include_hash.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || stat_local_file_blocking(path, include_hash))
        .await
        .map_err(|error| format!("failed to join local file stat task: {error}"))?
}

#[tauri::command]
pub(crate) async fn read_remote_file_for_edit(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut request: ReadRemoteFileRequest,
    pool: State<'_, SftpPool>,
    remote_file_reads: State<'_, RemoteFileReadCancellationRegistry>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
) -> Result<ReadEditableFileResponse, RemoteFsError> {
    let operation_id = request.operation_id.clone();
    info!(
        "Reading remote file for edit operation_id={} path={} {}",
        operation_id,
        request.path,
        summarize_remote_connection_request(&request.connection)
    );
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let cancel_flag = remote_file_reads
        .register(operation_id.clone())
        .map_err(|message| RemoteFsError::Other { message })?;
    let host_key = SftpTransferLimiter::host_bucket_key(&request.connection);
    let permit = match transfer_limiter
        .acquire_interactive(
            &host_key,
            Some(&cancel_flag),
            REMOTE_FILE_READ_CANCELLED_MESSAGE,
        )
        .await
    {
        Ok(permit) => permit,
        Err(message) => {
            let _ = remote_file_reads.remove(&operation_id, &cancel_flag);
            return Err(RemoteFsError::Other { message });
        }
    };
    let task_cancel_flag = cancel_flag.clone();
    let prompt_app = app.clone();
    let prompt_cancel_flag = cancel_flag.clone();
    let task_result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-edit-read-{}", uuid::Uuid::new_v4()),
            move || prompt_cancel_flag.load(std::sync::atomic::Ordering::SeqCst),
            || {
                read_remote_file_for_edit_blocking(
                    request,
                    Some(&pool),
                    Some(&known_hosts),
                    task_cancel_flag,
                )
            },
        )
    })
    .await;
    let _ = remote_file_reads.remove(&operation_id, &cancel_flag);
    let result = task_result.unwrap_or_else(|error| {
        Err(RemoteFsError::Other {
            message: format!("failed to join remote edit read task: {error}"),
        })
    });
    if let Err(error) = &result {
        error!("Read remote file for edit failed operation_id={operation_id}: {error:?}");
    }
    result
}

#[tauri::command]
pub(crate) async fn write_remote_file(
    app: AppHandle,
    db: State<'_, crate::db::Database>,
    orphans: State<'_, crate::sftp_orphans::SftpOrphanRegistry>,
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut request: WriteRemoteFileRequest,
    pool: State<'_, SftpPool>,
    remote_file_reads: State<'_, RemoteFileReadCancellationRegistry>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
) -> Result<WriteFileResponse, RemoteFsError> {
    let operation_id = request.operation_id.clone();
    info!(
        "Writing remote file operation_id={} path={} force={} {}",
        operation_id,
        request.path,
        request.force,
        summarize_remote_connection_request(&request.connection)
    );
    let db = db.inner().clone();
    let orphans = orphans.inner().clone();
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let cancel_flag = remote_file_reads
        .register(operation_id.clone())
        .map_err(|message| RemoteFsError::Other { message })?;
    let host_key = SftpTransferLimiter::host_bucket_key(&request.connection);
    let permit = match transfer_limiter
        .acquire_interactive(
            &host_key,
            Some(&cancel_flag),
            REMOTE_FILE_READ_CANCELLED_MESSAGE,
        )
        .await
    {
        Ok(permit) => permit,
        Err(message) => {
            let _ = remote_file_reads.remove(&operation_id, &cancel_flag);
            return Err(RemoteFsError::Other { message });
        }
    };
    let task_cancel_flag = cancel_flag.clone();
    let prompt_app = app.clone();
    let prompt_cancel_flag = cancel_flag.clone();
    let task_result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        let orphan_context =
            crate::sftp_orphans::SftpOrphanContext::new(db, orphans, &request.connection);
        crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-edit-write-{}", uuid::Uuid::new_v4()),
            move || prompt_cancel_flag.load(std::sync::atomic::Ordering::SeqCst),
            || {
                write_remote_file_blocking(
                    request,
                    Some(&pool),
                    Some(&known_hosts),
                    task_cancel_flag,
                    Some(&orphan_context),
                )
            },
        )
    })
    .await;
    let _ = remote_file_reads.remove(&operation_id, &cancel_flag);
    let result = task_result.unwrap_or_else(|error| {
        Err(RemoteFsError::Other {
            message: format!("failed to join remote file write task: {error}"),
        })
    });
    match &result {
        Ok(response) => {
            info!(
                "Wrote remote file operation_id={} path={} status={} size={}",
                operation_id, response.path, response.status, response.size
            );
        }
        Err(error) => {
            error!("Write remote file failed operation_id={operation_id}: {error:?}");
        }
    }
    result
}

#[tauri::command]
pub(crate) async fn preview_remote_file(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut request: ReadRemoteFileRequest,
    pool: State<'_, SftpPool>,
    remote_file_reads: State<'_, RemoteFileReadCancellationRegistry>,
    transfer_limiter: State<'_, SftpTransferLimiter>,
) -> Result<tauri::ipc::Response, RemoteFsError> {
    let operation_id = request.operation_id.clone();
    info!(
        "Previewing remote file operation_id={} path={} {}",
        operation_id,
        request.path,
        summarize_remote_connection_request(&request.connection)
    );
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let cancel_flag = remote_file_reads
        .register(operation_id.clone())
        .map_err(|message| RemoteFsError::Other { message })?;
    let host_key = SftpTransferLimiter::host_bucket_key(&request.connection);
    let permit = match transfer_limiter
        .acquire_interactive(
            &host_key,
            Some(&cancel_flag),
            REMOTE_FILE_READ_CANCELLED_MESSAGE,
        )
        .await
    {
        Ok(permit) => permit,
        Err(message) => {
            let _ = remote_file_reads.remove(&operation_id, &cancel_flag);
            return Err(RemoteFsError::Other { message });
        }
    };
    let task_cancel_flag = cancel_flag.clone();
    let prompt_app = app.clone();
    let prompt_cancel_flag = cancel_flag.clone();
    let task_result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-preview-{}", uuid::Uuid::new_v4()),
            move || prompt_cancel_flag.load(std::sync::atomic::Ordering::SeqCst),
            || {
                crate::remote_fs::read_remote_file_raw_blocking(
                    request,
                    Some(&pool),
                    Some(&known_hosts),
                    task_cancel_flag,
                )
            },
        )
    })
    .await;
    let _ = remote_file_reads.remove(&operation_id, &cancel_flag);
    let result = task_result.unwrap_or_else(|error| {
        Err(RemoteFsError::Other {
            message: format!("failed to join file preview task: {error}"),
        })
    });
    match &result {
        Ok(response) => {
            info!(
                "Previewed remote file operation_id={} path={} size={} is_text={} truncated={}",
                operation_id, response.path, response.size, response.is_text, response.truncated
            );
        }
        Err(RemoteFsError::Other { message })
            if message.as_str() == REMOTE_FILE_READ_CANCELLED_MESSAGE =>
        {
            debug!("Cancelled remote file preview operation_id={operation_id}");
        }
        Err(error) => {
            error!("Preview remote file failed operation_id={operation_id}: {error:?}");
        }
    }
    result.map(|response| tauri::ipc::Response::new(response.into_ipc_frame()))
}

#[tauri::command]
pub(crate) async fn cancel_remote_file_read(
    remote_file_reads: State<'_, RemoteFileReadCancellationRegistry>,
    operation_id: String,
) -> Result<(), String> {
    debug!("Cancelling remote file read operation_id={operation_id}");
    remote_file_reads.cancel(&operation_id)
}

#[tauri::command]
pub(crate) async fn update_remote_permissions(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut request: UpdateRemotePermissionsRequest,
    pool: State<'_, SftpPool>,
) -> Result<(), RemoteFsError> {
    info!(
        "Updating remote permissions path={} permissions={:04o} {}",
        request.path,
        request.permissions,
        summarize_remote_connection_request(&request.connection)
    );
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    let known_hosts = remote_known_hosts_path(&app)?;
    let prompt_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)
            .map_err(|message| RemoteFsError::Other { message })?;
        crate::connection::interactive_auth::with_prompt_scope(
            prompt_app,
            format!("sftp-chmod-{}", uuid::Uuid::new_v4()),
            || false,
            || update_remote_permissions_blocking(request, Some(&pool), Some(&known_hosts)),
        )
    })
    .await
    .map_err(|error| RemoteFsError::Other {
        message: format!("failed to join permissions update task: {error}"),
    })?;
    if let Err(error) = &result {
        error!("Update remote permissions failed: {error:?}");
    } else {
        info!("Updated remote permissions successfully");
    }
    result
}

fn detect_key_type(private_key: &str) -> &'static str {
    let normalized = private_key.to_lowercase();
    if normalized.contains("-----begin rsa private key-----") || normalized.contains("ssh-rsa") {
        return "rsa";
    }
    if normalized.contains("-----begin ec private key-----") || normalized.contains("ecdsa-sha2") {
        return "ecdsa";
    }
    if normalized.contains("ssh-ed25519") {
        return "ed25519";
    }
    if normalized.contains("-----begin dsa private key-----") || normalized.contains("ssh-dss") {
        return "dsa";
    }
    if normalized.contains("-----begin openssh private key-----") {
        let base64_body: String = private_key
            .lines()
            .map(str::trim)
            .filter(|line| {
                !line.is_empty() && !line.starts_with("-----BEGIN") && !line.starts_with("-----END")
            })
            .collect();
        if let Ok(decoded) =
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, base64_body)
        {
            if let Ok(text) = String::from_utf8(decoded) {
                let lower = text.to_lowercase();
                if lower.contains("ssh-ed25519") {
                    return "ed25519";
                }
                if lower.contains("ssh-rsa") {
                    return "rsa";
                }
                if lower.contains("ecdsa-sha2") {
                    return "ecdsa";
                }
                if lower.contains("ssh-dss") {
                    return "dsa";
                }
            }
        }
    }
    "unknown"
}

#[tauri::command]
pub(crate) fn store_key_credential(
    credentials: State<'_, crate::keychain::CredentialManager>,
    database: State<'_, Database>,
    mut request: KeyCredentialRequest,
) -> Result<(), String> {
    if request.kind != crate::models::KeyCredentialKind::KeyFile {
        return Err("generic key credentials must contain a private key file".to_string());
    }
    if request.id.trim().is_empty() {
        return Err("key credential id cannot be empty".to_string());
    }
    if request.label.trim().is_empty() {
        return Err("key credential label cannot be empty".to_string());
    }
    if database
        .key_credential_service(&request.id)?
        .is_some_and(|service| service != crate::keychain::KEY_SERVICE)
    {
        return Err("profile passwords cannot be edited as SSH keys".to_string());
    }
    let previous_payload = credentials.retrieve_key_credential(&request.id)?;
    prepare_key_credential(&mut request, previous_payload.as_deref())?;
    let private_key = request.private_key.as_deref().unwrap_or_default();
    let updated_at = crate::db::current_timestamp_ms();
    let key_type = request
        .key_type
        .filter(|t| !t.is_empty() && t != "unknown")
        .unwrap_or_else(|| detect_key_type(private_key).to_string());
    let payload = serde_json::json!({
        "kind": request.kind.to_string(),
        "label": request.label,
        "privateKey": request.private_key,
        "publicKey": request.public_key,
        "keyType": key_type,
        "updatedAt": updated_at,
    });
    credentials.store_key_credential(&request.id, &payload.to_string())?;
    if let Err(error) = database.upsert_key_credential(
        &request.id,
        &request.label,
        &key_type,
        &request.kind.to_string(),
        crate::keychain::KEY_SERVICE,
        request.public_key.as_deref(),
        None,
        updated_at,
    ) {
        warn!(
            "Failed to persist key credential metadata for id={}, rolling back native value: {}",
            request.id, error
        );
        let rollback_result = match previous_payload {
            Some(previous) => credentials.store_key_credential(&request.id, &previous),
            None => credentials.delete_key_credential(&request.id),
        };
        if let Err(rollback_error) = rollback_result {
            warn!(
                "Failed to roll back native key credential id={}: {}",
                request.id, rollback_error
            );
        }
        return Err(error);
    }
    Ok(())
}

// Merge unchanged secrets inside the backend so ordinary edits never send a
// stored private key to the webview. Public metadata uses the SSH format parser.
fn prepare_key_credential(
    request: &mut KeyCredentialRequest,
    previous: Option<&str>,
) -> Result<(), String> {
    let replacing = request.private_key.is_some();
    if !replacing {
        let previous: serde_json::Value =
            serde_json::from_str(previous.ok_or_else(|| "key credential not found".to_string())?)
                .map_err(|_| "invalid stored key credential".to_string())?;
        request.private_key = previous
            .get("privateKey")
            .and_then(|v| v.as_str())
            .map(String::from);
        if request.public_key.is_none() {
            request.public_key = previous
                .get("publicKey")
                .and_then(|v| v.as_str())
                .map(String::from);
        }
    }
    let private_key = request
        .private_key
        .as_deref()
        .filter(|key| !key.trim().is_empty())
        .ok_or_else(|| "key credential private key cannot be empty".to_string())?;
    let derived = ssh_key::PrivateKey::from_openssh(private_key)
        .ok()
        .map(|key| key.public_key().clone());
    let supplied = request
        .public_key
        .as_deref()
        .filter(|key| !key.trim().is_empty())
        .map(ssh_key::PublicKey::from_openssh)
        .transpose()
        .map_err(|_| "invalid SSH public key".to_string())?;
    if let (Some(derived), Some(supplied)) = (&derived, &supplied) {
        if derived.key_data() != supplied.key_data() {
            return Err("public key does not match the private key".to_string());
        }
    }
    if let Some(public_key) = derived.or(supplied) {
        request.key_type = Some(public_key.algorithm().to_string());
        request.public_key = Some(
            public_key
                .to_openssh()
                .map_err(|_| "invalid SSH public key".to_string())?,
        );
    } else {
        request.public_key = None;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn list_key_credentials(
    database: State<'_, Database>,
) -> Result<Vec<KeyCredentialSummary>, String> {
    database.list_key_credentials()
}

#[tauri::command]
pub(crate) fn retrieve_key_credential(
    credentials: State<'_, crate::keychain::CredentialManager>,
    id: String,
) -> Result<Option<KeyCredentialResponse>, String> {
    let Some(json) = credentials.retrieve_key_credential(&id)? else {
        return Ok(None);
    };
    let value = serde_json::from_str::<serde_json::Value>(&json)
        .map_err(|e| format!("failed to parse key credential: {e}"))?;
    let kind = value
        .get("kind")
        .and_then(|v| v.as_str())
        .map(|s| match s {
            "password" => crate::models::KeyCredentialKind::Password,
            _ => crate::models::KeyCredentialKind::KeyFile,
        })
        .unwrap_or(crate::models::KeyCredentialKind::KeyFile);
    Ok(Some(KeyCredentialResponse {
        id: id.clone(),
        label: value
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or(&id)
            .to_string(),
        kind,
        private_key: value
            .get("privateKey")
            .and_then(|v| v.as_str())
            .map(String::from),
        public_key: value
            .get("publicKey")
            .and_then(|v| v.as_str())
            .map(String::from),
        key_type: value
            .get("keyType")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string(),
        updated_at: value.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0),
    }))
}

#[tauri::command]
pub(crate) fn delete_key_credential(
    credentials: State<'_, crate::keychain::CredentialManager>,
    database: State<'_, Database>,
    id: String,
) -> Result<Vec<String>, String> {
    let service = database
        .key_credential_service(&id)?
        .unwrap_or_else(|| crate::keychain::KEY_SERVICE.to_string());
    let referencing = if service == crate::keychain::KEY_SERVICE {
        database.list_profiles_referencing_key(&id)?
    } else {
        Vec::new()
    };
    if service == crate::keychain::KEY_SERVICE {
        credentials.delete_key_credential(&id)?;
    } else if service == crate::keychain::PROFILE_PASSWORD_SERVICE {
        credentials.delete_profile_password(&id)?;
    } else {
        return Err("unsupported credential service".to_string());
    }
    database.delete_key_credential(&id)?;
    if service == crate::keychain::KEY_SERVICE {
        database.clear_keychain_key_id_references(&id)?;
    }
    if !referencing.is_empty() {
        log::info!(
            "Cleared keychain_key_id for {} profile(s) referencing deleted key {id}",
            referencing.len()
        );
    }
    Ok(referencing)
}

fn expand_home_path(path: &str, home: &std::path::Path) -> std::path::PathBuf {
    if path == "~" {
        return home.to_path_buf();
    }
    path.strip_prefix("~/")
        .or_else(|| path.strip_prefix("~\\"))
        .map_or_else(
            || std::path::PathBuf::from(path),
            |suffix| home.join(suffix),
        )
}

const MAX_READ_TEXT_FILE_BYTES: u64 = 10 * 1024 * 1024;

#[tauri::command]
pub(crate) async fn read_text_file(app: AppHandle, path: String) -> Result<String, String> {
    let resolved = if path == "~" || path.starts_with("~/") || path.starts_with("~\\") {
        let home = app
            .path()
            .home_dir()
            .map_err(|error| format!("failed to resolve home directory: {error}"))?;
        expand_home_path(&path, &home)
    } else {
        std::path::PathBuf::from(&path)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let metadata = std::fs::metadata(&resolved)
            .map_err(|e| format!("failed to inspect file {}: {e}", resolved.display()))?;
        if metadata.len() > MAX_READ_TEXT_FILE_BYTES {
            return Err(format!(
                "file {} exceeds maximum readable size ({} bytes)",
                resolved.display(),
                MAX_READ_TEXT_FILE_BYTES
            ));
        }
        let file = std::fs::File::open(&resolved)
            .map_err(|e| format!("failed to read file {}: {e}", resolved.display()))?;
        let mut bytes = Vec::with_capacity((metadata.len() as usize).min(64 * 1024));
        std::io::Read::take(file, MAX_READ_TEXT_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("failed to read file {}: {e}", resolved.display()))?;
        if bytes.len() as u64 > MAX_READ_TEXT_FILE_BYTES {
            return Err(format!(
                "file {} exceeds maximum readable size ({} bytes)",
                resolved.display(),
                MAX_READ_TEXT_FILE_BYTES
            ));
        }
        String::from_utf8(bytes)
            .map_err(|e| format!("file {} is not valid UTF-8: {e}", resolved.display()))
    })
    .await
    .map_err(|e| format!("failed to join text file read task: {e}"))?
}

#[tauri::command]
pub(crate) fn read_openssh_config(
    app: AppHandle,
) -> Result<crate::models::OpenSshConfigSnapshot, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("failed to resolve home directory: {error}"))?;
    crate::openssh_config::read_openssh_config_snapshot(&home)
}

#[tauri::command]
pub(crate) fn store_profile_password(
    credentials: State<'_, crate::keychain::CredentialManager>,
    database: State<'_, Database>,
    profile_id: String,
    password: String,
) -> Result<(), String> {
    let updated_at = crate::db::current_timestamp_ms();
    let profile_name = database
        .get_profile(&profile_id)?
        .map(|p| p.name)
        .unwrap_or_else(|| profile_id.clone());
    let previous_password = credentials.retrieve_profile_password(&profile_id)?;
    credentials.store_profile_password(&profile_id, &password)?;
    if let Err(error) = database.upsert_key_credential(
        &profile_id,
        &profile_name,
        "profile",
        "password",
        crate::keychain::PROFILE_PASSWORD_SERVICE,
        None,
        None,
        updated_at,
    ) {
        let rollback_result = match previous_password {
            Some(previous) => credentials.store_profile_password(&profile_id, &previous),
            None => credentials.delete_profile_password(&profile_id),
        };
        if let Err(rollback_error) = rollback_result {
            warn!(
                "Failed to roll back native profile password id={}: {}",
                profile_id, rollback_error
            );
        }
        return Err(error);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn retrieve_profile_password(
    credentials: State<'_, crate::keychain::CredentialManager>,
    profile_id: String,
) -> Result<Option<String>, String> {
    credentials.retrieve_profile_password(&profile_id)
}

#[tauri::command]
pub(crate) fn delete_profile_password(
    credentials: State<'_, crate::keychain::CredentialManager>,
    database: State<'_, Database>,
    profile_id: String,
) -> Result<(), String> {
    credentials.delete_profile_password(&profile_id)?;
    database.delete_key_credential_metadata(&profile_id, crate::keychain::PROFILE_PASSWORD_SERVICE)
}

#[tauri::command]
pub(crate) fn store_profile_secret(
    credentials: State<'_, crate::keychain::CredentialManager>,
    profile_id: String,
    kind: crate::keychain::ProfileSecretKind,
    value: String,
) -> Result<(), String> {
    credentials.store_profile_secret(&profile_id, kind, &value)
}

#[tauri::command]
pub(crate) fn retrieve_profile_secret(
    credentials: State<'_, crate::keychain::CredentialManager>,
    profile_id: String,
    kind: crate::keychain::ProfileSecretKind,
) -> Result<Option<String>, String> {
    credentials.retrieve_profile_secret(&profile_id, kind)
}

#[tauri::command]
pub(crate) fn delete_profile_secrets(
    credentials: State<'_, crate::keychain::CredentialManager>,
    database: State<'_, Database>,
    profile_id: String,
) -> Result<(), String> {
    credentials.delete_all_profile_secrets(&profile_id)?;
    database.delete_key_credential_metadata(&profile_id, crate::keychain::PROFILE_PASSWORD_SERVICE)
}

#[tauri::command]
pub(crate) fn delete_profile_secret(
    credentials: State<'_, crate::keychain::CredentialManager>,
    profile_id: String,
    kind: crate::keychain::ProfileSecretKind,
) -> Result<(), String> {
    credentials.delete_profile_secret(&profile_id, kind)
}

fn load_keychain_private_key(
    credentials: &crate::keychain::CredentialManager,
    key_id: &str,
) -> Result<String, String> {
    let json = credentials
        .retrieve_key_credential(key_id)?
        .ok_or_else(|| format!("keychain key not found: {key_id}"))?;
    let value = serde_json::from_str::<serde_json::Value>(&json)
        .map_err(|e| format!("failed to parse key credential: {e}"))?;
    value
        .get("privateKey")
        .and_then(|v| v.as_str())
        .map(String::from)
        .ok_or_else(|| "key credential missing privateKey".to_string())
}

pub(crate) fn resolve_keychain_key_for_remote(
    credentials: &crate::keychain::CredentialManager,
    request: &mut RemoteConnectionRequest,
) -> Result<(), String> {
    if request.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return Ok(());
    }
    if let Some(key_id) = request.keychain_key_id.as_deref() {
        if request.private_key_data.is_none() {
            request.private_key_data = Some(load_keychain_private_key(credentials, key_id)?);
        }
    }
    if let Some(ref mut jump) = request.jump_host {
        resolve_keychain_key_for_jump_host(credentials, jump)?;
    }
    Ok(())
}

pub(crate) fn resolve_keychain_key_for_jump_host(
    credentials: &crate::keychain::CredentialManager,
    jump: &mut JumpHostConfig,
) -> Result<(), String> {
    if let Some(key_id) = jump.keychain_key_id.as_deref() {
        if jump.private_key_data.is_none() {
            jump.private_key_data = Some(load_keychain_private_key(credentials, key_id)?);
        }
    }
    Ok(())
}

fn remote_known_hosts_path(app: &AppHandle) -> Result<std::path::PathBuf, RemoteFsError> {
    crate::known_hosts::known_hosts_path(app).map_err(|message| RemoteFsError::Other { message })
}

fn resolve_keychain_key_for_session(
    credentials: &crate::keychain::CredentialManager,
    request: &mut SessionCreateRequest,
) -> Result<(), String> {
    if let Some(key_id) = request.keychain_key_id.as_deref() {
        if request.private_key_data.is_none() {
            request.private_key_data = Some(load_keychain_private_key(credentials, key_id)?);
        }
    }
    if let Some(ref mut jump) = request.jump_host {
        if let Some(key_id) = jump.keychain_key_id.as_deref() {
            if jump.private_key_data.is_none() {
                jump.private_key_data = Some(load_keychain_private_key(credentials, key_id)?);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn start_port_forward(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    forwards_state: State<'_, crate::port_forward::PortForwardManager>,
    mut request: PortForwardStartRequest,
) -> Result<crate::port_forward::PortForwardRuntime, String> {
    info!(
        "Starting port forward operation_id={} profile_id={} config_id={}",
        request.operation_id, request.profile_id, request.forward.id
    );
    let is_system_openssh =
        request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh;
    if is_system_openssh {
        crate::system_ssh::args::SystemSshTarget::from_remote_request(&request.connection)?;
    } else {
        validate_connection_fields(&request.connection.host, &request.connection.username)?;
    }
    crate::port_forward::validate_start_request(&request)?;
    let known_hosts = crate::known_hosts::known_hosts_path(&app)?;
    if !is_system_openssh {
        resolve_keychain_key_for_remote(&credentials, &mut request.connection)?;
    }

    let local_listener =
        if !is_system_openssh && request.forward.kind != crate::models::PortForwardKind::Remote {
            Some(crate::port_forward::bind_local_listener(&request.forward)?)
        } else {
            None
        };
    let cancel_flag = forwards_state.register(&request)?;
    let runtime = forwards_state
        .list()?
        .into_iter()
        .find(|runtime| runtime.operation_id == request.operation_id)
        .ok_or_else(|| "registered port forward disappeared".to_string())?;
    if let Err(error) = app.emit(crate::port_forward::PORT_FORWARD_EVENT, &runtime) {
        warn!("Failed to emit initial port forward state: {error}");
    }

    let manager = (*forwards_state).clone();
    let worker_app = app.clone();
    let known_hosts = known_hosts.to_string_lossy().to_string();
    thread::spawn(move || {
        crate::port_forward::start_port_forward(
            worker_app,
            manager,
            request,
            cancel_flag,
            local_listener,
            known_hosts,
        );
    });

    Ok(runtime)
}

#[tauri::command]
pub(crate) fn stop_port_forward(
    app: AppHandle,
    forwards_state: State<'_, crate::port_forward::PortForwardManager>,
    operation_id: String,
) -> Result<crate::port_forward::PortForwardRuntime, String> {
    info!("Stopping port forward operation_id={operation_id}");
    let runtime = forwards_state.cancel(&operation_id)?;
    if let Err(error) = app.emit(crate::port_forward::PORT_FORWARD_EVENT, &runtime) {
        warn!("Failed to emit stopping port forward state: {error}");
    }
    Ok(runtime)
}

#[tauri::command]
pub(crate) fn stop_all_port_forwards(
    app: AppHandle,
    forwards_state: State<'_, crate::port_forward::PortForwardManager>,
) -> Result<Vec<crate::port_forward::PortForwardRuntime>, String> {
    let runtimes = forwards_state.cancel_all()?;
    for runtime in &runtimes {
        if let Err(error) = app.emit(crate::port_forward::PORT_FORWARD_EVENT, runtime) {
            warn!("Failed to emit stopping port forward state: {error}");
        }
    }
    Ok(runtimes)
}

#[tauri::command]
pub(crate) fn list_port_forwards(
    forwards_state: State<'_, crate::port_forward::PortForwardManager>,
) -> Result<Vec<crate::port_forward::PortForwardRuntime>, String> {
    forwards_state.list()
}

#[tauri::command]
pub(crate) async fn check_host_key(
    app: AppHandle,
    request: HostKeyCheckRequest,
) -> Result<HostKeyCheckResult, String> {
    info!("Checking host key for {}:{}", request.host, request.port);
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::known_hosts::check_host_key_blocking(&app, &request)
    })
    .await
    .map_err(|error| format!("failed to join host key check task: {error}"))?;
    match &result {
        Ok(r) => info!("Host key check result: {:?}", r.status),
        Err(e) => warn!("Host key check failed: {e}"),
    }
    result
}

#[tauri::command]
pub(crate) async fn preflight_connection(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    preflights: State<'_, PreflightCancellationRegistry>,
    control_masters: State<'_, crate::system_ssh::ControlMasterManager>,
    mut request: ConnectionPreflightRequest,
) -> Result<ConnectionPreflightResult, String> {
    if request.operation_id.is_empty()
        || !request.operation_id.is_ascii()
        || !request
            .operation_id
            .chars()
            .enumerate()
            .all(|(index, character)| {
                (index == 0 && character.is_ascii_alphanumeric())
                    || (index > 0
                        && (character.is_ascii_alphanumeric()
                            || matches!(character, '.' | '_' | ':' | '-')))
            })
        || request.operation_id.len() > 128
    {
        return Err("invalid connection preflight operation id".to_string());
    }

    let operation_id = request.operation_id.clone();
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        let cancel_flag = preflights.register(operation_id.clone())?;
        let control_masters = control_masters.inner().clone();
        let task_operation_id = operation_id.clone();
        info!("Starting system OpenSSH preflight operation_id={operation_id}");
        let result = tauri::async_runtime::spawn_blocking(move || {
            crate::system_ssh::preflight::preflight_system_openssh(
                request.connection,
                task_operation_id,
                &control_masters,
                &cancel_flag,
            )
        })
        .await;
        let _ = preflights.remove(&operation_id);
        let result = result.map_err(|error| format!("failed to join preflight task: {error}"))?;
        info!(
            "Finished system OpenSSH preflight operation_id={} status={:?}",
            operation_id, result.status
        );
        return Ok(result);
    }

    resolve_keychain_key_for_remote(&credentials, &mut request.connection)?;
    let endpoint = summarize_remote_connection_request(&request.connection);
    let known_hosts_path = crate::known_hosts::known_hosts_path(&app)?;
    let cancel_flag = preflights.register(operation_id.clone())?;
    info!("Starting connection preflight operation_id={operation_id} {endpoint}");

    let task_operation_id = operation_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let prompt_cancellation = Arc::clone(&cancel_flag);
        crate::connection::interactive_auth::with_prompt_scope(
            app,
            task_operation_id.clone(),
            move || prompt_cancellation.load(AtomicOrdering::SeqCst),
            || {
                crate::connection::preflight_connection(
                    request.connection,
                    task_operation_id,
                    &known_hosts_path,
                    &cancel_flag,
                )
            },
        )
    })
    .await;

    // Always release the operation id, including when the blocking task panics.
    let _ = preflights.remove(&operation_id);
    let result = result.map_err(|error| format!("failed to join preflight task: {error}"))?;
    info!(
        "Finished connection preflight operation_id={} status={:?}",
        operation_id, result.status
    );
    Ok(result)
}

#[tauri::command]
pub(crate) fn cancel_connection_preflight(
    preflights: State<'_, PreflightCancellationRegistry>,
    operation_id: String,
) -> Result<(), String> {
    info!("Cancelling connection preflight operation_id={operation_id}");
    preflights.cancel(&operation_id)
}

#[tauri::command]
pub(crate) async fn trust_host(
    app: AppHandle,
    credentials: State<'_, crate::keychain::CredentialManager>,
    mut request: TrustHostRequest,
) -> Result<(), String> {
    info!("Trusting host {}:{}", request.host, request.port);
    if let Some(jump) = &mut request.jump_host {
        resolve_keychain_key_for_jump_host(&credentials, jump)?;
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        crate::known_hosts::trust_host_blocking(&app, &request)
    })
    .await
    .map_err(|error| format!("failed to join trust host task: {error}"))?;
    if let Err(error) = &result {
        error!("Trust host failed: {error}");
    } else {
        info!("Host trusted successfully");
    }
    result
}

fn verified_open_url(url: &str) -> Result<url::Url, String> {
    if url.len() > 16_384 || url.chars().any(char::is_control) {
        return Err("invalid external URL".into());
    }
    let parsed = url::Url::parse(url).map_err(|_| "invalid external URL")?;
    if !matches!(parsed.scheme(), "http" | "https" | "mailto") {
        return Err("refused to open URL with disallowed scheme".into());
    }
    Ok(parsed)
}

#[tauri::command]
pub(crate) fn open_url(url: String) -> Result<(), String> {
    let url = verified_open_url(&url)?;

    #[cfg(target_os = "windows")]
    {
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        let wide: Vec<u16> = url
            .as_str()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        // The association handler receives the URL directly as a document.
        let result = unsafe {
            ShellExecuteW(
                null_mut(),
                null(),
                wide.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        } as isize;
        if result <= 32 {
            return Err(format!("failed to open URL: shell error {result}"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url.as_str())
            .spawn()
            .map_err(|error| format!("failed to open URL: {error}"))?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(url.as_str())
            .spawn()
            .map_err(|error| format!("failed to open URL: {error}"))?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn list_known_hosts(app: AppHandle) -> Result<Vec<KnownHostEntry>, String> {
    use crate::known_hosts::known_hosts_path;
    use ssh2::{KnownHostFileKind, Session};
    use std::fs;

    let path = known_hosts_path(&app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }

    let content = fs::read_to_string(&path)
        .map_err(|error| format!("failed to read known hosts file: {error}"))?;
    let session =
        Session::new().map_err(|error| format!("failed to create ssh session: {error}"))?;
    let mut known_hosts = session
        .known_hosts()
        .map_err(|error| format!("failed to initialize known hosts: {error}"))?;

    if let Err(error) = known_hosts.read_file(&path, KnownHostFileKind::OpenSSH) {
        warn!("Failed to parse known hosts file: {error}");
    }

    Ok(crate::known_hosts::parse_known_hosts_content(&content))
}

#[tauri::command]
pub(crate) fn remove_known_host(app: AppHandle, host: String, port: u16) -> Result<(), String> {
    use crate::known_hosts::{known_hosts_path, KNOWN_HOSTS_WRITE_LOCK};
    use std::fs;

    let _lock = KNOWN_HOSTS_WRITE_LOCK
        .lock()
        .map_err(|_| "known hosts write lock poisoned".to_string())?;

    let path = known_hosts_path(&app)?;
    if !path.exists() {
        return Ok(());
    }

    let content = fs::read_to_string(&path)
        .map_err(|error| format!("failed to read known hosts file: {error}"))?;
    let target_prefix = if port == 22 {
        format!("{host} ")
    } else {
        format!("[{host}]:{port} ")
    };

    let filtered: Vec<String> = content
        .lines()
        .filter(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                return true;
            }
            !trimmed.starts_with(&target_prefix)
        })
        .map(|line| line.to_string())
        .collect();

    fs::write(&path, filtered.join("\n"))
        .map_err(|error| format!("failed to write known hosts file: {error}"))?;
    Ok(())
}

#[tauri::command]
pub(crate) fn list_log_files(app: AppHandle) -> Result<Vec<LogFileInfo>, String> {
    use std::fs;

    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("failed to resolve log dir: {error}"))?;
    let log_dir = crate::path_utils::shellspan_log_dir(&home);

    if !log_dir.exists() {
        return Ok(Vec::new());
    }

    let mut files = Vec::new();
    for entry in
        fs::read_dir(&log_dir).map_err(|error| format!("failed to read log dir: {error}"))?
    {
        let entry = entry.map_err(|error| format!("failed to read log dir entry: {error}"))?;
        let name = entry.file_name().to_string_lossy().to_string();
        if !(name.starts_with("backend") || name.starts_with("frontend")) || !name.ends_with(".log")
        {
            continue;
        }

        let metadata = entry
            .metadata()
            .map_err(|error| format!("failed to read log file metadata: {error}"))?;
        let modified_at = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs())
            .unwrap_or(0);

        files.push(LogFileInfo {
            name,
            size: metadata.len(),
            modified_at,
        });
    }

    files.sort_by_key(|file| std::cmp::Reverse(file.modified_at));
    Ok(files)
}

#[tauri::command]
pub(crate) async fn read_log_chunk(
    app: AppHandle,
    name: String,
    cursor: Option<crate::log_reader::LogCursor>,
) -> Result<crate::log_reader::LogChunk, String> {
    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    let dir = crate::path_utils::shellspan_log_dir(&home);
    tauri::async_runtime::spawn_blocking(move || crate::log_reader::read_chunk(&dir, &name, cursor))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn read_log_file(app: AppHandle, name: String) -> Result<String, String> {
    use std::fs;

    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("failed to resolve log dir: {error}"))?;
    let log_dir = crate::path_utils::shellspan_log_dir(&home);
    let path = log_dir.join(&name);

    if !path.exists() {
        return Err(format!("log file not found: {name}"));
    }

    let metadata = fs::metadata(&path)
        .map_err(|error| format!("failed to read log file metadata: {error}"))?;
    const MAX_SIZE: u64 = 2 * 1024 * 1024;
    let size = metadata.len().min(MAX_SIZE);

    let content = if size == metadata.len() {
        fs::read_to_string(&path).map_err(|error| format!("failed to read log file: {error}"))?
    } else {
        let mut file =
            fs::File::open(&path).map_err(|error| format!("failed to open log file: {error}"))?;
        use std::io::Read;
        let mut buffer = vec![0u8; size as usize];
        file.read_exact(&mut buffer)
            .map_err(|error| format!("failed to read log file: {error}"))?;
        String::from_utf8_lossy(&buffer).to_string()
    };

    Ok(content)
}

#[tauri::command]
pub(crate) async fn export_log_file(
    name: String,
    content: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = rfd::FileDialog::new()
            .set_title("导出日志")
            .set_file_name(&name)
            .save_file();
        match path {
            Some(path) => {
                std::fs::write(&path, content)
                    .map_err(|error| format!("failed to write log file: {error}"))?;
                Ok(Some(portable_local_path(&path)))
            }
            None => Ok(None),
        }
    })
    .await
    .map_err(|error| format!("failed to run save dialog: {error}"))?
}

#[tauri::command]
pub(crate) async fn list_local_directory(
    app: AppHandle,
    path: String,
) -> Result<LocalDirectoryListing, String> {
    let target = if path.is_empty() {
        app.path()
            .home_dir()
            .map_err(|error| format!("failed to resolve home directory: {error}"))?
    } else {
        std::path::PathBuf::from(&path)
    };
    tauri::async_runtime::spawn_blocking(move || list_local_directory_blocking(target))
        .await
        .map_err(|error| format!("failed to join local directory listing task: {error}"))?
}

fn list_local_directory_blocking(
    target: std::path::PathBuf,
) -> Result<LocalDirectoryListing, String> {
    use std::fs;

    let canonical =
        fs::canonicalize(&target).map_err(|error| format!("failed to resolve path: {error}"))?;
    if !canonical.is_dir() {
        return Err(format!("path is not a directory: {}", canonical.display()));
    }

    let parent_path = canonical.parent().map(portable_local_path);

    const MAX_LOCAL_DIRECTORY_ENTRIES: usize = 100_000;
    let mut entries = Vec::new();
    for entry in
        fs::read_dir(&canonical).map_err(|error| format!("failed to read directory: {error}"))?
    {
        if entries.len() >= MAX_LOCAL_DIRECTORY_ENTRIES {
            return Err(format!(
                "directory {} exceeds maximum listing limit ({MAX_LOCAL_DIRECTORY_ENTRIES} entries)",
                canonical.display()
            ));
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                debug!("Skipping unreadable local directory entry: {error}");
                continue;
            }
        };
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(error) => {
                debug!(
                    "Skipping local directory entry with unreadable metadata path={}: {error}",
                    entry.path().display()
                );
                continue;
            }
        };
        let path = portable_local_path(&entry.path());
        let name = entry.file_name().to_string_lossy().to_string();

        let kind = if metadata.is_dir() {
            RemoteFileKind::Directory
        } else if metadata.is_symlink() {
            RemoteFileKind::Symlink
        } else if metadata.is_file() {
            RemoteFileKind::File
        } else {
            RemoteFileKind::Other
        };

        let modified_at = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs());

        entries.push(LocalFileEntry {
            path,
            name,
            kind,
            size: if metadata.is_dir() {
                None
            } else {
                Some(metadata.len())
            },
            modified_at,
        });
    }

    entries.sort_by(|left, right| match (&left.kind, &right.kind) {
        (RemoteFileKind::Directory, RemoteFileKind::Directory) => left.name.cmp(&right.name),
        (RemoteFileKind::Directory, _) => std::cmp::Ordering::Less,
        (_, RemoteFileKind::Directory) => std::cmp::Ordering::Greater,
        _ => left.name.cmp(&right.name),
    });

    Ok(LocalDirectoryListing {
        path: portable_local_path(&canonical),
        parent_path,
        entries,
    })
}

fn configure_local_terminal_environment(command: &mut CommandBuilder) {
    // Desktop applications on macOS and Windows commonly start without TERM.
    // Interactive shells and plugins (notably zsh-autosuggestions) then fall
    // back to incomplete terminal capabilities and their ZLE redraw sequences
    // leave stale characters on screen. Keep this aligned with the terminal
    // type requested for SSH sessions in session.rs.
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command.env("TERM_PROGRAM", "ShellSpan");
    command.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
}

fn configure_local_terminal_home(
    command: &mut CommandBuilder,
    home: Option<&std::ffi::OsStr>,
) -> Result<(), String> {
    if let Some(home) = home {
        let path = std::path::Path::new(home);
        if !path.is_absolute() || !path.is_dir() {
            return Err("local shell HOME must be an existing absolute directory".into());
        }
        command.env("HOME", home);
        command.cwd(path);
    }
    Ok(())
}

fn configure_local_terminal_cwd(
    command: &mut CommandBuilder,
    working_directory: Option<&str>,
) -> Result<(), String> {
    let Some(raw) = working_directory.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(());
    };
    let path = crate::local_fs::normalize_local_os_path(raw);
    if !path.is_absolute() || !path.is_dir() {
        return Err("working directory must be an existing absolute directory".into());
    }
    command.cwd(path);
    Ok(())
}

#[cfg(unix)]
fn configure_local_bash_locale(command: &mut CommandBuilder) {
    // A desktop launch can leave Readline in the C locale. Honor the user's
    // character locale and default to UTF-8 only when none of its inputs is set.
    if ["LC_ALL", "LC_CTYPE", "LANG"]
        .into_iter()
        .all(|key| command.get_env(key).is_none_or(|value| value.is_empty()))
    {
        #[cfg(target_os = "macos")]
        command.env("LANG", "en_US.UTF-8");
        #[cfg(not(target_os = "macos"))]
        command.env("LANG", "C.UTF-8");
    }
}

fn remote_connection_request_from_session(
    request: &SessionCreateRequest,
) -> RemoteConnectionRequest {
    RemoteConnectionRequest {
        host: request.host.clone(),
        port: request.port,
        username: request.username.clone(),
        auth_method: request.auth_method,
        password: request.password.clone(),
        keychain_key_id: request.keychain_key_id.clone(),
        private_key_data: request.private_key_data.clone(),
        passphrase: request.passphrase.clone(),
        identity_files: request.identity_files.clone(),
        jump_host: request.jump_host.clone(),
        transport_mode: request.transport_mode,
        openssh_alias: request.openssh_alias.clone(),
        remote_helper_mode: request.remote_helper_mode,
    }
}

struct PoolInvalidationGuard<'a> {
    pool: &'a SftpPool,
    connection_request: &'a RemoteConnectionRequest,
    should_invalidate: bool,
}

fn should_prepare_remote_integration(remote_rollout_enabled: bool) -> bool {
    remote_rollout_enabled
}

impl<'a> Drop for PoolInvalidationGuard<'a> {
    fn drop(&mut self) {
        if self.should_invalidate {
            self.pool.invalidate(self.connection_request);
        }
    }
}

pub(crate) fn spawn_ssh_thread(
    app: AppHandle,
    session_id: String,
    request: SessionCreateRequest,
    rx: std::sync::mpsc::Receiver<SessionCommand>,
    wake: SessionWakeSource,
    output_ready: Arc<AtomicBool>,
    output_paused: Arc<AtomicBool>,
    pool: SftpPool,
    connection_request: RemoteConnectionRequest,
    connection_result_tx: Option<std::sync::mpsc::Sender<Result<(), CreateSessionError>>>,
    connection_deadline: Instant,
) {
    thread::spawn(move || {
        let cancellation_app = app.clone();
        let cancellation_session_id = session_id.clone();
        let cancelled = move || {
            cancellation_app
                .try_state::<SessionManager>()
                .is_none_or(|manager| manager.target_state(&cancellation_session_id).is_err())
        };
        debug!("Spawned SSH worker session_id={session_id}");
        let mut pool_invalidation_guard = PoolInvalidationGuard {
            pool: &pool,
            connection_request: &connection_request,
            should_invalidate: false,
        };
        let identity = SessionIdentity {
            title: request.name.clone(),
            host: request.host.clone(),
            port: request.port,
            username: request.username.clone(),
        };

        let tx_for_connected = connection_result_tx.clone();
        let bootstrap_remote_integration = should_prepare_remote_integration(
            app.try_state::<crate::agent_runtime::AgentRuntime>()
                .and_then(|runtime| runtime.terminal_broker_snapshot(None).ok())
                .is_some_and(|snapshot| snapshot.remote_bound_terminal_rollout.enabled),
        );
        let on_connected = move || match tx_for_connected.as_ref() {
            Some(tx) => tx.send(Ok(())).map_err(|_| {
                "SSH connection waiter stopped before readiness publication".to_string()
            }),
            None => Ok(()),
        };
        let mut activity = crate::petdex::ActivityGuard::start_owned(
            &app,
            crate::petdex::ActivitySource::Ssh,
            crate::petdex::ActivityPhase::Connecting,
            pool.activity_owner(&connection_request),
            crate::petdex::types::ActivityKind::Connect,
        );
        let (run_result, connection_failure) = terminal_deadline::run_with_plain_ssh_fallback(
            connection_deadline,
            cancelled.clone(),
            |startup_mode| {
                if cancelled() {
                    return Err(ConnectionError::Other {
                        message: "SSH connection cancelled".into(),
                    });
                }
                if let TerminalStartupMode::PlainRetry(reason) = &startup_mode {
                    match reason {
                        terminal_deadline::PlainSshRetryReason::NativeTimeout => {
                            warn!("Native SSH startup timed out; retrying ordinary SSH session_id={session_id}");
                        }
                        terminal_deadline::PlainSshRetryReason::NativeUnavailable(_) => {
                            warn!("Ordinary SSH startup timed out after native setup was declined; retrying ordinary SSH session_id={session_id}");
                        }
                    }
                }
                run_ssh_session(
                    &app,
                    &session_id,
                    &request,
                    &rx,
                    &wake,
                    Arc::clone(&output_ready),
                    Arc::clone(&output_paused),
                    bootstrap_remote_integration,
                    startup_mode,
                    &on_connected,
                    &mut activity,
                )
            },
        );
        let run_result = run_result.map_err(|error| {
            connection_failure.map_or(error, |message| ConnectionError::Other { message })
        });

        match run_result {
            Ok(message) => {
                activity.transition(crate::petdex::ActivityPhase::Cancelled);
                let (reason_kind, retryable) =
                    classify_closed_reason(message.as_deref(), SessionStatus::Disconnected);
                info!(
                    "SSH session ended session_id={} reason={}",
                    session_id,
                    message.as_deref().unwrap_or("remote shell closed")
                );
                let _ = emit_status(
                    &app,
                    &session_id,
                    SessionStatus::Disconnected,
                    message.clone(),
                );
                let _ = emit_closed(
                    &app,
                    &session_id,
                    Some(identity),
                    message,
                    reason_kind,
                    retryable,
                );
            }
            Err(connection_error) => {
                activity.transition(petdex_ssh_failure_phase(&rx));
                if let Some(tx) = connection_result_tx.as_ref() {
                    let _ = tx.send(Err(connection_error.to_create_session_error()));
                }
                let message = connection_error.message();
                error!("SSH session failed session_id={session_id}: {message}");
                let retryable = is_transport_disconnect_message(&message);
                if retryable {
                    pool_invalidation_guard.should_invalidate = true;
                }
                let _ = emit_status(
                    &app,
                    &session_id,
                    SessionStatus::Error,
                    Some(message.clone()),
                );
                let _ = emit_closed(
                    &app,
                    &session_id,
                    Some(identity),
                    Some(message),
                    if retryable {
                        ClosedReasonKind::TransportDisconnect
                    } else {
                        ClosedReasonKind::Error
                    },
                    retryable,
                );
            }
        }
    });
}

// --- Database commands ---

// Called only after the SSH worker has ended. A close queued during blocking
// connect/setup is cancellation even if setup returns an error before the
// session loop can consume it. No live input is discarded.
fn petdex_ssh_failure_phase(
    rx: &std::sync::mpsc::Receiver<SessionCommand>,
) -> crate::petdex::ActivityPhase {
    loop {
        match rx.try_recv() {
            Ok(SessionCommand::Close) | Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                return crate::petdex::ActivityPhase::Cancelled
            }
            Ok(_) => {}
            Err(std::sync::mpsc::TryRecvError::Empty) => {
                return crate::petdex::ActivityPhase::Failed
            }
        }
    }
}

#[tauri::command]
pub(crate) fn list_profiles(db: State<'_, Database>) -> Result<Vec<ProfileRow>, String> {
    db.list_profiles()
}

#[tauri::command]
pub(crate) fn add_profile(db: State<'_, Database>, profile: ProfileRow) -> Result<(), String> {
    db.insert_profile(&profile)
}

#[tauri::command]
pub(crate) fn update_profile(
    db: State<'_, Database>,
    id: String,
    profile: ProfileRow,
) -> Result<(), String> {
    let previous = db.get_profile(&id).ok().flatten();
    db.update_profile(&id, &profile)?;
    if let Some(old) = previous {
        let helper_disabled = old.remote_helper_mode == crate::models::RemoteHelperMode::Enabled
            && profile.remote_helper_mode != crate::models::RemoteHelperMode::Enabled;
        let identity_changed = old.host != profile.host
            || old.port != profile.port
            || old.username != profile.username
            || old.transport_mode != profile.transport_mode
            || old.openssh_alias != profile.openssh_alias
            || old.jump_host_config != profile.jump_host_config;
        if helper_disabled || identity_changed {
            crate::remote_helper::RemoteHelperManager::global().close_for_profile_row(&old);
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn remove_profile(db: State<'_, Database>, id: String) -> Result<(), String> {
    let previous = db.get_profile(&id).ok().flatten();
    db.delete_profile(&id)?;
    if let Some(old) = previous {
        crate::remote_helper::RemoteHelperManager::global().close_for_profile_row(&old);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn get_profile_sudo_policy(
    db: State<'_, Database>,
    profile_id: String,
) -> Result<crate::sudo_policy::ProfileSudoPolicy, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.profile_sudo_policy(&profile_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn get_profile_sandbox(
    db: State<'_, Database>,
    profile_id: String,
) -> Result<crate::remote_sandbox::ProfileSandbox, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.profile_sandbox(&profile_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn list_profile_sandbox_modes(
    db: State<'_, Database>,
) -> Result<std::collections::HashMap<String, crate::remote_sandbox::Mode>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.list_profile_sandbox_modes())
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn save_profile_sandbox(
    db: State<'_, Database>,
    profile_id: String,
    binding: String,
    policy: Option<crate::remote_sandbox::Policy>,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.save_profile_sandbox(&profile_id, &binding, policy)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn append_profile_sandbox_domain(
    db: State<'_, Database>,
    profile_id: String,
    domain: String,
) -> Result<crate::remote_sandbox::ProfileSandbox, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.append_profile_sandbox_domain(&profile_id, &domain)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn test_profile_sandbox(
    app: AppHandle,
    db: State<'_, Database>,
    credentials: State<'_, crate::keychain::CredentialManager>,
    preflights: State<'_, PreflightCancellationRegistry>,
    profile_id: String,
    binding: String,
    policy: crate::remote_sandbox::Policy,
    operation_id: String,
) -> Result<crate::remote_sandbox::TestResult, String> {
    policy.validate()?;
    if operation_id.is_empty()
        || operation_id.len() > 128
        || !operation_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
    {
        return Err("invalid sandbox preflight operation id".into());
    }
    let db = db.inner().clone();
    let credentials = credentials.inner().clone();
    let known_hosts = crate::known_hosts::known_hosts_path(&app)?;
    let flag = preflights.register(operation_id.clone())?;
    let id = operation_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let saved = db.profile_sandbox(&profile_id)?;
        if saved.binding != binding {
            return Err("SANDBOX_POLICY_CHANGED".to_owned());
        }
        let trusted_keys = crate::remote_sandbox::trust_snapshot(&known_hosts)?;
        let connection = crate::agent_runtime::connection_for_saved_profile(
            &profile_id,
            &saved.host,
            saved.port,
            &saved.username,
            &db,
            &credentials,
        )?;
        let result =
            crate::remote_sandbox::test_executor(connection, &policy, id, &known_hosts, flag);
        if db.profile_sandbox(&profile_id)?.binding != binding
            || crate::remote_sandbox::trust_snapshot(&known_hosts)? != trusted_keys
        {
            return Err("SANDBOX_POLICY_CHANGED".into());
        }
        Ok(result)
    })
    .await;
    let _ = preflights.remove(&operation_id);
    result.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn deploy_profile_sandbox(
    app: AppHandle,
    db: State<'_, Database>,
    credentials: State<'_, crate::keychain::CredentialManager>,
    preflights: State<'_, PreflightCancellationRegistry>,
    profile_id: String,
    binding: String,
    policy: crate::remote_sandbox::Policy,
    operation_id: String,
) -> Result<crate::remote_sandbox::DeployResult, String> {
    policy.validate()?;
    if !policy.uses_l3_subsystem() {
        return Err("SANDBOX_DEPLOY_REQUIRES_BUBBLEWRAP_MODE".into());
    }
    if operation_id.is_empty()
        || operation_id.len() > 128
        || !operation_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
    {
        return Err("invalid sandbox deploy operation id".into());
    }
    let db = db.inner().clone();
    let credentials = credentials.inner().clone();
    let known_hosts = crate::known_hosts::known_hosts_path(&app)?;
    let flag = preflights.register(operation_id.clone())?;
    let id = operation_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let saved = db.profile_sandbox(&profile_id)?;
        if saved.binding != binding {
            return Err("SANDBOX_POLICY_CHANGED".to_owned());
        }
        let trusted_keys = crate::remote_sandbox::trust_snapshot(&known_hosts)?;
        let connection = crate::agent_runtime::connection_for_saved_profile(
            &profile_id,
            &saved.host,
            saved.port,
            &saved.username,
            &db,
            &credentials,
        )?;
        let result = crate::remote_sandbox::deploy_executor(
            &profile_id,
            connection,
            &policy,
            id,
            &known_hosts,
            flag,
        );
        if db.profile_sandbox(&profile_id)?.binding != binding
            || crate::remote_sandbox::trust_snapshot(&known_hosts)? != trusted_keys
        {
            return Err("SANDBOX_POLICY_CHANGED".into());
        }
        Ok(result)
    })
    .await;
    let _ = preflights.remove(&operation_id);
    result.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn stage_profile_sandbox_deploy_script(
    app: AppHandle,
    db: State<'_, Database>,
    credentials: State<'_, crate::keychain::CredentialManager>,
    preflights: State<'_, PreflightCancellationRegistry>,
    profile_id: String,
    binding: String,
    policy: crate::remote_sandbox::Policy,
    operation_id: String,
) -> Result<crate::remote_sandbox::StagedDeployScriptResult, String> {
    policy.validate()?;
    if !policy.uses_l3_subsystem() {
        return Err("SANDBOX_DEPLOY_REQUIRES_BUBBLEWRAP_MODE".into());
    }
    if operation_id.is_empty()
        || operation_id.len() > 128
        || !operation_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
    {
        return Err("invalid sandbox stage script operation id".into());
    }
    let db = db.inner().clone();
    let credentials = credentials.inner().clone();
    let known_hosts = crate::known_hosts::known_hosts_path(&app)?;
    let flag = preflights.register(operation_id.clone())?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let saved = db.profile_sandbox(&profile_id)?;
        if saved.binding != binding {
            return Err("SANDBOX_POLICY_CHANGED".to_owned());
        }
        let trusted_keys = crate::remote_sandbox::trust_snapshot(&known_hosts)?;
        let connection = crate::agent_runtime::connection_for_saved_profile(
            &profile_id,
            &saved.host,
            saved.port,
            &saved.username,
            &db,
            &credentials,
        )?;
        let staged =
            crate::remote_sandbox::stage_deploy_script(connection, &policy, &known_hosts, flag)?;
        if db.profile_sandbox(&profile_id)?.binding != binding
            || crate::remote_sandbox::trust_snapshot(&known_hosts)? != trusted_keys
        {
            return Err("SANDBOX_POLICY_CHANGED".into());
        }
        Ok(staged)
    })
    .await;
    let _ = preflights.remove(&operation_id);
    result.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn create_profile_sandbox_workspace(
    app: AppHandle,
    db: State<'_, Database>,
    credentials: State<'_, crate::keychain::CredentialManager>,
    preflights: State<'_, PreflightCancellationRegistry>,
    profile_id: String,
    binding: String,
    policy: crate::remote_sandbox::Policy,
    operation_id: String,
) -> Result<crate::remote_sandbox::TestResult, String> {
    policy.validate()?;
    if !policy.uses_lightweight_bwrap() {
        return Err("SANDBOX_CREATE_WORKSPACE_REQUIRES_LIGHTWEIGHT_MODE".into());
    }
    if operation_id.is_empty()
        || operation_id.len() > 128
        || !operation_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
    {
        return Err("invalid sandbox workspace creation operation id".into());
    }
    let db = db.inner().clone();
    let credentials = credentials.inner().clone();
    let known_hosts = crate::known_hosts::known_hosts_path(&app)?;
    let flag = preflights.register(operation_id.clone())?;
    let id = operation_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let saved = db.profile_sandbox(&profile_id)?;
        if saved.binding != binding {
            return Err("SANDBOX_POLICY_CHANGED".to_owned());
        }
        let trusted_keys = crate::remote_sandbox::trust_snapshot(&known_hosts)?;
        let connection = crate::agent_runtime::connection_for_saved_profile(
            &profile_id,
            &saved.host,
            saved.port,
            &saved.username,
            &db,
            &credentials,
        )?;
        let report = crate::remote_sandbox::create_lightweight_workspace(
            connection,
            &policy,
            id,
            &known_hosts,
            flag,
        )?;
        if db.profile_sandbox(&profile_id)?.binding != binding
            || crate::remote_sandbox::trust_snapshot(&known_hosts)? != trusted_keys
        {
            return Err("SANDBOX_POLICY_CHANGED".into());
        }
        Ok(report)
    })
    .await;
    let _ = preflights.remove(&operation_id);
    result.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn save_profile_sudo_policy(
    db: State<'_, Database>,
    sessions: State<'_, SessionManager>,
    profile_id: String,
    input: crate::sudo_policy::SaveProfileSudoPolicy,
) -> Result<(), String> {
    let db = db.inner().clone();
    let sessions = sessions.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let current = db.profile_sudo_policy(&profile_id)?;
        if let Some(runner) = &input.runner {
            if current.runner.as_ref() != Some(runner)
                && (sessions.has_remote_account(&current.host, current.port, &current.username)?
                    || sessions.has_remote_account(&current.host, runner.port, &runner.username)?)
            {
                return Err("AGENT_SUDO_RUNNER_REQUIRES_DISCONNECT".into());
            }
        }
        db.save_profile_sudo_policy(&profile_id, input)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn load_preferences(db: State<'_, Database>) -> Result<Vec<(String, String)>, String> {
    db.load_preferences()
}

#[tauri::command]
pub(crate) fn save_preferences(
    db: State<'_, Database>,
    entries: Vec<(String, String)>,
) -> Result<(), String> {
    db.save_preferences(&entries)
}

#[tauri::command]
pub(crate) fn list_recent_profiles(db: State<'_, Database>) -> Result<Vec<String>, String> {
    db.list_recent_profiles()
}

#[tauri::command]
pub(crate) fn touch_recent_profile(
    db: State<'_, Database>,
    profile_id: String,
) -> Result<(), String> {
    db.touch_recent_profile(&profile_id)
}

#[tauri::command]
pub(crate) fn remove_recent_profile(
    db: State<'_, Database>,
    profile_id: String,
) -> Result<(), String> {
    db.remove_recent_profile(&profile_id)
}

#[tauri::command]
pub(crate) fn list_sftp_bookmarks(
    db: State<'_, Database>,
    host: String,
    port: u16,
    username: String,
) -> Result<Vec<SftpBookmarkRow>, String> {
    db.list_sftp_bookmarks(&host, port, &username)
}

#[tauri::command]
pub(crate) fn add_sftp_bookmark(
    db: State<'_, Database>,
    bookmark: SftpBookmarkRow,
) -> Result<(), String> {
    db.insert_sftp_bookmark(&bookmark)
}

#[tauri::command]
pub(crate) fn remove_sftp_bookmark(db: State<'_, Database>, id: String) -> Result<(), String> {
    db.delete_sftp_bookmark(&id)
}

#[tauri::command]
pub(crate) async fn load_terminal_workspace(
    db: State<'_, Database>,
) -> Result<Option<String>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.load_terminal_workspace())
        .await
        .map_err(|_| "terminal workspace load worker failed".to_string())?
}

#[tauri::command]
pub(crate) async fn save_terminal_workspace(
    db: State<'_, Database>,
    sessions_json: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.save_terminal_workspace(&sessions_json))
        .await
        .map_err(|_| "terminal workspace save worker failed".to_string())?
}

#[tauri::command]
pub(crate) async fn clear_terminal_workspace(db: State<'_, Database>) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.clear_terminal_workspace())
        .await
        .map_err(|_| "terminal workspace clear worker failed".to_string())?
}

#[tauri::command]
pub(crate) fn load_sftp_workspace(db: State<'_, Database>) -> Result<Option<String>, String> {
    db.load_sftp_workspace()
}

#[tauri::command]
pub(crate) async fn save_sftp_workspace(
    db: State<'_, Database>,
    workspace_json: String,
) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.save_sftp_workspace(&workspace_json))
        .await
        .map_err(|error| format!("failed to join save SFTP workspace task: {error}"))?
}

#[tauri::command]
pub(crate) async fn clear_sftp_workspace(db: State<'_, Database>) -> Result<(), String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.clear_sftp_workspace())
        .await
        .map_err(|error| format!("failed to join clear SFTP workspace task: {error}"))?
}

#[tauri::command]
pub(crate) async fn get_token_usage_overview(
    db: State<'_, Database>,
    query: crate::llm_usage::TokenUsageQuery,
) -> Result<crate::llm_usage::TokenUsageOverview, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::llm_usage::query_token_usage_overview(&db, &query)
    })
    .await
    .map_err(|_| "token usage overview worker failed".to_string())?
}

#[tauri::command]
pub(crate) async fn get_token_usage_day_detail(
    db: State<'_, Database>,
    query: crate::llm_usage::TokenUsageDayDetailQuery,
) -> Result<crate::llm_usage::TokenUsageDayDetail, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::llm_usage::query_token_usage_day_detail(&db, &query)
    })
    .await
    .map_err(|_| "token usage day detail worker failed".to_string())?
}

#[tauri::command]
pub(crate) async fn clear_token_usage_history(
    db: State<'_, Database>,
) -> Result<crate::llm_usage::ClearTokenUsageResult, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || crate::llm_usage::clear_token_usage_history(&db))
        .await
        .map_err(|_| "token usage clear worker failed".to_string())?
}

#[cfg(test)]
mod tests {
    include!("tests/commands.rs");
}

#[cfg(all(test, unix))]
#[path = "tests/credential_metadata.rs"]
mod credential_metadata_tests;
