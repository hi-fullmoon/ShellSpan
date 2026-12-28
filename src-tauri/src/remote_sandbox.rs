//! Connection policy and authenticated Bubblewrap subsystem. This module never
//! requests a login shell or the host SFTP subsystem.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::agent_runtime::AgentToolTargetNative;
use crate::db::Database;
use crate::models::RemoteConnectionRequest;

mod lightweight;
mod sftp;
pub(crate) use sftp::{AgentSftp, AgentSftpConnection};

const SUBSYSTEM: &str = "shellspan-bwrap-v1";
const POLICY_VERSION: u32 = 1;
const WORKSPACE_PARENT: &str = "/srv/shellspan-workspaces/";
const OUTSIDE: &str = "/var/lib/shellspan-sandbox/outside-probe";
const MAX_FRAME: usize = 512 * 1024;
const POLL: Duration = Duration::from_millis(15);
const VERIFY_CACHE_TTL: Duration = Duration::from_secs(300);
const VERIFY_CACHE_MAX_ENTRIES: usize = 128;
pub(crate) const SFTP_UNCERTAIN: &str = "SANDBOX_SFTP_UNCERTAIN: the SFTP operation or remote shutdown could not be confirmed; do not retry automatically";
pub(crate) const DIRECT_REQUIRED: &str =
    "SANDBOX_DIRECT_REQUIRED: use Direct execution for this SSH sandbox";
const SESSION_POLICY_CHANGED: &str =
    "SANDBOX_SESSION_POLICY_CHANGED: the connection sandbox requirement changed; start a new Agent Session or restore the policy";
const PROBES: &[&str] = &[
    "executorProtocol",
    "linux",
    "bubblewrap",
    "sandboxStart",
    "workspaceRead",
    "workspaceWrite",
    "outsideWorkspace",
    "processIsolation",
    "networkIsolation",
    "sandboxSftp",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Mode {
    ClientReadOnly,
    GuardedOps,
    ReadOnly,
    WorkspaceWrite,
}

impl Mode {
    pub(crate) fn uses_bubblewrap(self) -> bool {
        matches!(self, Self::ReadOnly | Self::WorkspaceWrite)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RemoteNetworkMode {
    #[default]
    Blocked,
    Allowlist,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RemoteNetworkPolicy {
    #[serde(default)]
    pub(crate) mode: RemoteNetworkMode,
    #[serde(default)]
    pub(crate) include_dev_registries: bool,
    #[serde(default)]
    pub(crate) custom_domains: Vec<String>,
}

const MAX_REMOTE_CUSTOM_DOMAINS: usize = 64;

impl RemoteNetworkPolicy {
    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.custom_domains.len() > MAX_REMOTE_CUSTOM_DOMAINS {
            return Err("SANDBOX_NETWORK_INVALID: too many custom domains".into());
        }
        for raw in &self.custom_domains {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            if crate::agent_runtime::normalize_domain_rule(trimmed).is_none() {
                return Err(format!(
                    "SANDBOX_NETWORK_INVALID: invalid domain allowlist rule '{trimmed}'"
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn normalized_custom_domains(&self) -> Vec<String> {
        let mut set = std::collections::BTreeSet::new();
        for raw in &self.custom_domains {
            if let Some(rule) = crate::agent_runtime::normalize_domain_rule(raw) {
                set.insert(rule);
            }
        }
        set.into_iter().collect()
    }

    pub(crate) fn to_sandbox_network_policy(&self) -> crate::agent_runtime::SandboxNetworkPolicy {
        use crate::agent_runtime::{SandboxNetworkMode, SandboxNetworkPolicy};
        if self.mode != RemoteNetworkMode::Allowlist {
            return SandboxNetworkPolicy::blocked();
        }
        let custom = self.normalized_custom_domains();
        match (self.include_dev_registries, custom.is_empty()) {
            (false, true) => SandboxNetworkPolicy::blocked(),
            (true, true) => SandboxNetworkPolicy {
                mode: SandboxNetworkMode::DevRegistries,
                custom_domains: Vec::new(),
            },
            (false, false) => SandboxNetworkPolicy {
                mode: SandboxNetworkMode::CustomAllowlist,
                custom_domains: custom,
            },
            (true, false) => {
                let base = SandboxNetworkPolicy {
                    mode: SandboxNetworkMode::DevRegistries,
                    custom_domains: Vec::new(),
                };
                base.with_extra_domains(&custom)
            }
        }
    }
}

fn is_safe_absolute_remote_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 512
        && !path.contains('\\')
        && !path.chars().any(char::is_control)
        && (path == "/"
            || (!path.ends_with('/')
                && !path
                    .split('/')
                    .skip(1)
                    .any(|part| matches!(part, "" | "." | ".."))))
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Policy {
    pub(crate) mode: Mode,
    #[serde(default)]
    pub(crate) workspace: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) strict_l3: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) network: Option<RemoteNetworkPolicy>,
}

impl Policy {
    pub(crate) fn is_strict_l3(&self) -> bool {
        match self.mode {
            Mode::ReadOnly => true,
            Mode::WorkspaceWrite => self.strict_l3.unwrap_or(true),
            Mode::ClientReadOnly | Mode::GuardedOps => false,
        }
    }

    pub(crate) fn uses_l3_subsystem(&self) -> bool {
        self.is_strict_l3()
    }

    pub(crate) fn uses_lightweight_bwrap(&self) -> bool {
        self.mode == Mode::WorkspaceWrite && !self.is_strict_l3()
    }

    pub(crate) fn effective_network_policy(&self) -> crate::agent_runtime::SandboxNetworkPolicy {
        if !self.uses_lightweight_bwrap() {
            return crate::agent_runtime::SandboxNetworkPolicy::blocked();
        }
        self.network
            .as_ref()
            .map(RemoteNetworkPolicy::to_sandbox_network_policy)
            .unwrap_or_else(crate::agent_runtime::SandboxNetworkPolicy::blocked)
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if let Some(network) = &self.network {
            network.validate()?;
        }
        if self.mode == Mode::GuardedOps {
            if !self.workspace.is_empty() && !is_safe_absolute_remote_path(&self.workspace) {
                return Err(
                    "SANDBOX_WORKSPACE_INVALID: use an absolute remote directory without '..' segments"
                        .into(),
                );
            }
            return Ok(());
        }
        if self.mode == Mode::ClientReadOnly {
            if !is_safe_absolute_remote_path(&self.workspace) {
                return Err(
                    "SANDBOX_WORKSPACE_INVALID: use an absolute remote directory without '..' segments"
                        .into(),
                );
            }
            return Ok(());
        }
        if self.uses_lightweight_bwrap() {
            if !is_safe_absolute_remote_path(&self.workspace) || self.workspace == "/" {
                return Err(
                    "SANDBOX_WORKSPACE_INVALID: use a non-root absolute remote directory without '..' segments"
                        .into(),
                );
            }
            return Ok(());
        }
        let name = self
            .workspace
            .strip_prefix(WORKSPACE_PARENT)
            .unwrap_or_default();
        if name.len() > 128
            || !name
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        {
            return Err("SANDBOX_WORKSPACE_INVALID: use a workspace directly under /srv/shellspan-workspaces".into());
        }
        Ok(())
    }

    pub(crate) fn contains(&self, root: &str) -> bool {
        if !root.starts_with('/') || root.contains('\\') || root.chars().any(char::is_control) {
            return false;
        }
        let trimmed = root.trim_end_matches('/');
        let normalized = if trimmed.is_empty() { "/" } else { trimmed };
        if normalized != "/"
            && normalized
                .split('/')
                .skip(1)
                .any(|p| matches!(p, "" | "." | ".."))
        {
            return false;
        }
        if self.workspace.is_empty() || self.workspace == "/" {
            return true;
        }
        normalized == self.workspace
            || normalized
                .strip_prefix(&self.workspace)
                .is_some_and(|suffix| suffix.starts_with('/'))
    }

    pub(crate) fn to_unified_policy(&self) -> crate::agent_runtime::SandboxPolicy {
        crate::agent_runtime::SandboxPolicy::for_remote(self)
    }

    fn request(&self, kind: &str) -> Value {
        json!({"type":kind,"workspace":self.workspace,"mode":self.mode})
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfileSandbox {
    pub(crate) binding: String,
    pub(crate) policy: Option<Policy>,
    #[serde(skip)]
    pub(crate) host: String,
    #[serde(skip)]
    pub(crate) port: u16,
    pub(crate) username: String,
    #[serde(skip)]
    pub(crate) was_configured: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct Binding {
    pub(crate) profile_id: String,
    pub(crate) state: ProfileSandbox,
    pub(crate) digest: String,
}

impl Binding {
    pub(crate) fn check(&self, db: &Database, known_hosts: &Path) -> Result<(), String> {
        let live = db.profile_sandbox(&self.profile_id)?;
        if live.binding != self.state.binding || approval_digest(&live, known_hosts)? != self.digest
        {
            return Err("SANDBOX_POLICY_CHANGED: request fresh authorization".into());
        }
        Ok(())
    }

    pub(crate) fn write<T>(
        &self,
        db: &Database,
        known_hosts: &Path,
        send: impl FnOnce() -> T,
    ) -> Result<T, String> {
        let _trust = crate::known_hosts::KNOWN_HOSTS_WRITE_LOCK
            .lock()
            .map_err(|_| "SANDBOX_HOST_KEYS_UNAVAILABLE")?;
        db.with_sandbox_dispatch(&self.profile_id, &self.state.binding, || {
            if approval_digest(&self.state, known_hosts)? != self.digest {
                return Err("SANDBOX_POLICY_CHANGED: trusted SSH host keys changed".into());
            }
            Ok(send())
        })?
    }
}

pub(crate) struct VisibleTerminalDispatch<'a> {
    pub(crate) target: &'a AgentToolTargetNative,
    pub(crate) binding: Option<&'a Binding>,
    pub(crate) database: &'a Database,
    pub(crate) known_hosts: &'a Path,
}

impl VisibleTerminalDispatch<'_> {
    pub(crate) fn write<T>(&self, send: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        match (self.target, self.binding) {
            (
                AgentToolTargetNative::Remote {
                    profile_id: Some(id),
                    ..
                },
                Some(binding),
            ) if id == &binding.profile_id => {
                if binding.state.policy.is_some() {
                    return Err(DIRECT_REQUIRED.into());
                }
                binding.write(self.database, self.known_hosts, send)?
            }
            (
                AgentToolTargetNative::Remote {
                    profile_id: None,
                    host,
                    port,
                    username,
                    ..
                },
                None,
            ) => self
                .database
                .with_unsandboxed_endpoint_dispatch(host, *port, username, send),
            _ => Err(
                "SANDBOX_CONNECTION_CHANGED: the visible SSH target has no matching policy binding"
                    .into(),
            ),
        }
    }
}

fn approval_digest(profile: &ProfileSandbox, known_hosts: &Path) -> Result<String, String> {
    let mut digest = Sha256::new();
    digest.update(POLICY_VERSION.to_be_bytes());
    digest.update(profile.binding.as_bytes());
    if let Some(policy) = &profile.policy {
        digest.update(policy.to_unified_policy().digest().as_bytes());
        digest.update(trust_snapshot(known_hosts)?);
    }
    Ok(hex::encode(digest.finalize()))
}

pub(crate) fn trust_snapshot(known_hosts: &Path) -> Result<sha2::digest::Output<Sha256>, String> {
    match std::fs::read(known_hosts) {
        Ok(contents) => Ok(Sha256::digest(contents)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Sha256::digest([])),
        Err(_) => Err("SANDBOX_HOST_KEYS_UNAVAILABLE".into()),
    }
}

pub(crate) fn binding_for_target(
    target: &AgentToolTargetNative,
    db: &Database,
    known_hosts: &Path,
) -> Result<Option<Binding>, String> {
    let AgentToolTargetNative::Remote {
        profile_id,
        host,
        port,
        username,
        ..
    } = target
    else {
        return Ok(None);
    };
    let Some(id) = profile_id else {
        return if db.endpoint_has_sandbox(host, *port, username)? {
            Err("SANDBOX_PROFILE_REQUIRED".into())
        } else {
            Ok(None)
        };
    };
    let state = db.profile_sandbox(id)?;
    if state.host != *host || state.port != *port || state.username != *username {
        return Err("SANDBOX_CONNECTION_CHANGED: the saved connection identity changed".into());
    }
    let digest = approval_digest(&state, known_hosts)?;
    Ok(Some(Binding {
        profile_id: id.clone(),
        state,
        digest,
    }))
}

pub(crate) fn guard_tool(
    binding: Option<&Binding>,
    name: &str,
    args: &Value,
) -> Result<(), String> {
    let Some(policy) = binding.and_then(|b| b.state.policy.as_ref()) else {
        return Ok(());
    };
    if policy.mode == Mode::GuardedOps {
        return match name {
            "read_file" | "list_directory" | "search_text" | "write_file" | "edit_file"
            | "apply_patch" | "transfer_file" | "inspect_host" | "inspect_service"
            | "query_logs" | "diagnose_endpoint" => Ok(()),
            "run_terminal_command" | "exec_command" if args["background"] != true => Ok(()),
            _ => Err(
                "SANDBOX_TOOL_UNAVAILABLE: this tool cannot run inside the remote guarded mode"
                    .into(),
            ),
        };
    }
    if policy.mode == Mode::ClientReadOnly {
        return match name {
            "read_file" | "list_directory" | "search_text" | "inspect_host" | "inspect_service"
            | "query_logs" | "diagnose_endpoint" => Ok(()),
            "run_terminal_command" | "exec_command"
                if args["background"] != true
                    && args["command"].as_str().is_some_and(|cmd| {
                        crate::agent_runtime::is_safe_remote_readonly_command_in_scope(
                            cmd,
                            &policy.workspace,
                        )
                    }) =>
            {
                Ok(())
            }
            "transfer_file" if args["direction"] == "download" => Ok(()),
            "write_file" | "edit_file" | "apply_patch" | "transfer_file" => {
                Err("SANDBOX_READ_ONLY: the remote workspace is read-only".into())
            }
            _ => Err(
                "SANDBOX_TOOL_UNAVAILABLE: this tool cannot run inside the remote sandbox".into(),
            ),
        };
    }
    match name {
        "run_terminal_command" | "exec_command" if args["background"] != true => Ok(()),
        "read_file" | "list_directory" | "search_text" => Ok(()),
        "write_file" | "edit_file" | "apply_patch" if policy.mode == Mode::WorkspaceWrite => Ok(()),
        "transfer_file"
            if args["direction"] == "download" || policy.mode == Mode::WorkspaceWrite =>
        {
            Ok(())
        }
        "write_file" | "edit_file" | "apply_patch" | "transfer_file" => {
            Err("SANDBOX_READ_ONLY: the remote workspace is read-only".into())
        }
        _ => Err("SANDBOX_TOOL_UNAVAILABLE: this tool cannot run inside the remote sandbox".into()),
    }
}

pub(crate) fn validate_session_requirement(
    binding: Option<&Binding>,
    required: Option<bool>,
) -> Result<(), String> {
    let configured = binding.is_some_and(|binding| binding.state.policy.is_some());
    let removed = !configured && binding.is_some_and(|binding| binding.state.was_configured);
    if required.is_some_and(|required| required != configured) || (required.is_none() && removed) {
        return Err(SESSION_POLICY_CHANGED.into());
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Reply {
    Executor {
        version: u32,
        linux: bool,
        bubblewrap: Bubblewrap,
        #[serde(default)]
        diagnostics: bool,
        package_manager: Option<String>,
        pid_namespace: Option<String>,
        net_namespace: Option<String>,
    },
    Probe {
        passed: Vec<String>,
        #[serde(default)]
        reason: Option<String>,
    },
    Sftp {
        version: u32,
    },
    Ready {
        receipt: String,
    },
    Unstarted {
        receipt: String,
    },
    Completed {
        receipt: String,
        state: CommandState,
        exit_code: i32,
        stdout: String,
        stderr: String,
        truncated: bool,
    },
    Rejected,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Bubblewrap {
    Available,
    Missing,
    Unusable,
}

fn install_command(manager: &str) -> Option<&'static str> {
    match manager {
        "apt-get" => Some("apt-get install bubblewrap"),
        "apk" => Some("apk add bubblewrap"),
        "dnf" => Some("dnf install bubblewrap"),
        "zypper" => Some("zypper install bubblewrap"),
        "pacman" => Some("pacman -S bubblewrap"),
        _ => None,
    }
}

#[derive(Debug, Copy, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CommandState {
    Exited,
    Cancelled,
    TimedOut,
    OutputLimit,
}

pub(crate) enum CommandOutcome {
    Confirmed {
        state: CommandState,
        exit_code: i32,
        stdout: String,
        stderr: String,
        truncated: bool,
        redacted_count: usize,
        blocked_domains: Vec<String>,
    },
    NotStarted(String),
    Uncertain,
}

#[derive(Clone)]
pub(crate) struct Control {
    pub(super) deadline: Instant,
    pub(super) cancelled: CancellationToken,
    flag: Option<Arc<AtomicBool>>,
}

impl Control {
    pub(crate) fn new(deadline: Instant, cancelled: CancellationToken) -> Self {
        Self {
            deadline,
            cancelled,
            flag: None,
        }
    }
    pub(crate) fn with_flag(deadline: Instant, flag: Arc<AtomicBool>) -> Self {
        Self {
            deadline,
            cancelled: CancellationToken::new(),
            flag: Some(flag),
        }
    }
    fn is_cancelled(&self) -> bool {
        self.cancelled.is_cancelled()
            || self
                .flag
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::SeqCst))
    }
    async fn wait_cancel(&self) {
        if self.flag.is_none() {
            return self.cancelled.cancelled().await;
        }
        while !self.is_cancelled() {
            tokio::time::sleep(POLL).await;
        }
    }
    fn check(&self) -> Result<(), String> {
        if self.is_cancelled() || Instant::now() >= self.deadline {
            Err("SANDBOX_INTERRUPTED: operation cancelled or timed out".into())
        } else {
            Ok(())
        }
    }
}

struct SandboxSession {
    ssh: crate::execution::SshExecutionSession,
    _guard: crate::connection::terminal_deadline::TerminalConnectionGuard,
    // The connection guard owns a thread-local slot and any jump bridge.
    _thread: std::marker::PhantomData<std::rc::Rc<()>>,
}

fn setup(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    control: &Control,
) -> Result<SandboxSession, String> {
    if connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return Err(
            "SANDBOX_SYSTEM_OPENSSH_UNSUPPORTED: remote Bubblewrap sandbox requires the Built-in SSH engine"
                .to_string(),
        );
    }
    control.check()?;
    let cancelled = control.clone();
    let guard = crate::connection::terminal_deadline::TerminalConnectionGuard::new(
        control.deadline,
        move || cancelled.is_cancelled(),
    );
    let ssh = crate::execution::open_ssh_execution_session(connection, known_hosts)
        .map_err(|_| "SANDBOX_SSH_UNAVAILABLE: check the connection, host keys, and credentials")?;
    crate::connection::terminal_deadline::complete()?;
    Ok(SandboxSession {
        ssh,
        _guard: guard,
        _thread: std::marker::PhantomData,
    })
}

fn open_channel(session: &ssh2::Session, control: &Control) -> Result<ssh2::Channel, String> {
    control.check()?;
    session.set_blocking(true);
    session.set_timeout(
        control
            .deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .clamp(1, 3000) as u32,
    );
    let mut channel = session
        .channel_session()
        .map_err(|_| "SANDBOX_SUBSYSTEM_UNAVAILABLE")?;
    channel
        .subsystem(SUBSYSTEM)
        .map_err(|_| "SANDBOX_SUBSYSTEM_UNAVAILABLE: install the versioned SSH subsystem")?;
    session.set_blocking(false);
    Ok(channel)
}

fn send_frame(
    channel: &mut ssh2::Channel,
    control: &Control,
    value: &Value,
    mut send: impl FnMut(&mut ssh2::Channel, &[u8]) -> Result<std::io::Result<usize>, String>,
) -> Result<(), String> {
    let mut data = serde_json::to_vec(value).map_err(|_| "SANDBOX_INVALID_REQUEST")?;
    data.push(b'\n');
    let mut remaining = data.as_slice();
    while !remaining.is_empty() {
        control.check()?;
        match send(channel, remaining)? {
            Ok(n) if n != 0 => remaining = &remaining[n..],
            Err(e) if e.kind() == ErrorKind::WouldBlock => std::thread::sleep(POLL),
            _ => return Err("SANDBOX_TRANSPORT_WRITE_FAILED".into()),
        }
    }
    Ok(())
}

fn read_frame(
    channel: &mut ssh2::Channel,
    control: &Control,
    data: &mut Vec<u8>,
) -> Result<Reply, String> {
    let mut buf = [0; 8192];
    loop {
        control.check()?;
        match channel.read(&mut buf) {
            Ok(n) if n > 0 && data.len() + n <= MAX_FRAME => {
                data.extend_from_slice(&buf[..n]);
                if data.contains(&b'\n') {
                    if data.last() != Some(&b'\n') {
                        return Err("SANDBOX_INVALID_RESPONSE".into());
                    }
                    return serde_json::from_slice(data)
                        .map_err(|_| "SANDBOX_INVALID_RESPONSE".into());
                }
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => std::thread::sleep(POLL),
            _ => return Err("SANDBOX_RESPONSE_UNAVAILABLE".into()),
        }
    }
}

fn exchange(session: &ssh2::Session, control: &Control, request: &Value) -> Result<Reply, String> {
    let mut channel = open_channel(session, control)?;
    send_frame(&mut channel, control, request, |c, b| Ok(c.write(b)))?;
    read_frame(&mut channel, control, &mut Vec::new())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SandboxFailureReason {
    RootAccountUnsupported,
    InvalidWorkspacePath,
    UntrustedDeployDirs,
    WorkspaceNotDedicatedMount,
    WorkspaceMountOptionsInvalid,
    OutsideWitnessMissing,
    RootfsIncomplete,
    SeccompUnavailable,
    UserNamespaceUnavailable,
    ExecutorOutdated,
    SandboxLaunchFailed,
}

impl SandboxFailureReason {
    pub(super) fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "rootAccountUnsupported" => Some(Self::RootAccountUnsupported),
            "invalidWorkspacePath" => Some(Self::InvalidWorkspacePath),
            "untrustedDeployDirs" => Some(Self::UntrustedDeployDirs),
            "workspaceNotDedicatedMount" => Some(Self::WorkspaceNotDedicatedMount),
            "workspaceMountOptionsInvalid" => Some(Self::WorkspaceMountOptionsInvalid),
            "outsideWitnessMissing" => Some(Self::OutsideWitnessMissing),
            "rootfsIncomplete" => Some(Self::RootfsIncomplete),
            "seccompUnavailable" => Some(Self::SeccompUnavailable),
            "userNamespaceUnavailable" => Some(Self::UserNamespaceUnavailable),
            "executorOutdated" => Some(Self::ExecutorOutdated),
            "sandboxLaunchFailed" => Some(Self::SandboxLaunchFailed),
            _ => None,
        }
    }
}

pub(super) fn fallback_l3_failure_reason(
    username: &str,
    diagnostics_supported: bool,
) -> SandboxFailureReason {
    if username.trim().eq_ignore_ascii_case("root") {
        SandboxFailureReason::RootAccountUnsupported
    } else if !diagnostics_supported {
        SandboxFailureReason::ExecutorOutdated
    } else {
        SandboxFailureReason::SandboxLaunchFailed
    }
}

pub(crate) struct Verification {
    passed: Vec<&'static str>,
    protocol_version: Option<u32>,
    diagnostics_supported: bool,
    bubblewrap: Option<Bubblewrap>,
    pub(crate) install_command: Option<&'static str>,
    pub(crate) failure_reason: Option<SandboxFailureReason>,
}

impl Verification {
    fn verified(&self) -> Result<(), String> {
        if self.bubblewrap == Some(Bubblewrap::Missing) {
            return Err("SANDBOX_BUBBLEWRAP_MISSING: ask the administrator to install Bubblewrap, then test the executor again".into());
        }
        PROBES
            .iter()
            .find(|id| !self.passed.contains(id))
            .map_or(Ok(()), |id| {
                Err(format!(
                    "SANDBOX_UNVERIFIED: {id} did not pass; no operation was started"
                ))
            })
    }

    pub(crate) fn steps(&self) -> impl Iterator<Item = (&'static str, bool)> + '_ {
        PROBES.iter().map(|id| (*id, self.passed.contains(id)))
    }

    pub(crate) fn package_missing(&self) -> bool {
        self.bubblewrap == Some(Bubblewrap::Missing)
    }

    pub(crate) fn empty() -> Self {
        Self {
            passed: Vec::new(),
            protocol_version: None,
            diagnostics_supported: false,
            bubblewrap: None,
            install_command: None,
            failure_reason: None,
        }
    }
}

fn verify_session(session: &ssh2::Session, policy: &Policy, control: &Control) -> Verification {
    let mut result = Verification::empty();
    if let Ok(Reply::Executor {
        version,
        linux,
        bubblewrap,
        diagnostics,
        package_manager,
        pid_namespace,
        net_namespace,
    }) = exchange(session, control, &json!({"type":"inspect"}))
    {
        result.protocol_version = Some(version);
        result.diagnostics_supported = diagnostics;
        if version != POLICY_VERSION {
            return result;
        }
        result.passed.push("executorProtocol");
        if linux {
            result.passed.push("linux");
        }
        if bubblewrap == Bubblewrap::Available {
            result.passed.push("bubblewrap");
        }
        if linux && bubblewrap == Bubblewrap::Missing {
            result.install_command = package_manager.as_deref().and_then(install_command);
        }
        if linux && bubblewrap == Bubblewrap::Available {
            if let Ok(Reply::Probe { passed, reason }) =
                exchange(session, control, &policy.request("probe"))
            {
                result.passed.extend(
                    PROBES[3..9]
                        .iter()
                        .copied()
                        .filter(|id| passed.iter().any(|s| s == id)),
                );
                result.failure_reason = reason.as_deref().and_then(SandboxFailureReason::from_wire);
            }
            if result.passed.len() == 9 {
                if let (Some(pid), Some(net)) = (pid_namespace, net_namespace) {
                    if sftp::probe(session, policy, control, &pid, &net).is_ok() {
                        result.passed.push("sandboxSftp");
                    }
                }
            }
        }
        if linux {
            result.bubblewrap = Some(bubblewrap);
        }
    }
    result
}

#[derive(Default)]
struct VerifyCache {
    entries: HashMap<(String, String), Instant>,
}

impl VerifyCache {
    fn is_valid(&mut self, profile_id: &str, digest: &str, now: Instant) -> bool {
        let key = (profile_id.to_owned(), digest.to_owned());
        match self.entries.get(&key).copied() {
            Some(expires_at) if now < expires_at => true,
            Some(_) => {
                self.entries.remove(&key);
                false
            }
            None => false,
        }
    }

    fn record(&mut self, profile_id: &str, digest: &str, now: Instant, ttl: Duration) {
        self.entries.retain(|_, expires_at| now < *expires_at);
        if self.entries.len() >= VERIFY_CACHE_MAX_ENTRIES {
            self.entries.clear();
        }
        self.entries
            .insert((profile_id.to_owned(), digest.to_owned()), now + ttl);
    }

    fn invalidate_profile(&mut self, profile_id: &str) {
        self.entries.retain(|(id, _), _| id != profile_id);
    }
}

fn verify_cache() -> &'static Mutex<VerifyCache> {
    static CACHE: OnceLock<Mutex<VerifyCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(VerifyCache::default()))
}

pub(super) fn invalidate_verify_cache(profile_id: &str) {
    if let Ok(mut cache) = verify_cache().lock() {
        cache.invalidate_profile(profile_id);
    }
}

fn verify_session_light(session: &ssh2::Session, control: &Control) -> Result<(), String> {
    match exchange(session, control, &json!({"type":"inspect"}))? {
        Reply::Executor {
            version: POLICY_VERSION,
            linux: true,
            bubblewrap: Bubblewrap::Available,
            ..
        } => Ok(()),
        Reply::Executor {
            bubblewrap: Bubblewrap::Missing,
            ..
        } => Err("SANDBOX_BUBBLEWRAP_MISSING: ask the administrator to install Bubblewrap, then test the executor again".into()),
        _ => Err("SANDBOX_UNVERIFIED: executorProtocol did not pass; no operation was started".into()),
    }
}

pub(super) fn ensure_verified(
    session: &ssh2::Session,
    binding: &Binding,
    policy: &Policy,
    control: &Control,
) -> Result<(), String> {
    let now = Instant::now();
    let cached = verify_cache()
        .lock()
        .map(|mut cache| cache.is_valid(&binding.profile_id, &binding.digest, now))
        .unwrap_or(false);
    if cached {
        if let Err(error) = verify_session_light(session, control) {
            invalidate_verify_cache(&binding.profile_id);
            return Err(error);
        }
        return Ok(());
    }
    verify_session(session, policy, control).verified()?;
    if let Ok(mut cache) = verify_cache().lock() {
        cache.record(
            &binding.profile_id,
            &binding.digest,
            Instant::now(),
            VERIFY_CACHE_TTL,
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests;

pub(crate) fn verify(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    policy: &Policy,
    control: &Control,
) -> Verification {
    match setup(connection, known_hosts, control) {
        Ok(session) => verify_session(&session.ssh.target, policy, control),
        Err(_) => Verification::empty(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TestResult {
    ssh: crate::models::ConnectionPreflightResult,
    steps: Vec<(&'static str, crate::models::ConnectionPreflightStepStatus)>,
    protocol_version: Option<u32>,
    pub(crate) passed: bool,
    cancelled: bool,
    package_missing: bool,
    install_command: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure_reason: Option<SandboxFailureReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    deploy_script: Option<String>,
}

const BWRAP_EXECUTOR_SCRIPT: &str = include_str!("../../scripts/remote-sandbox/shellspan-bwrap-v1");

pub(crate) fn deployment_script(policy: &Policy, install_cmd: Option<&str>) -> String {
    use base64::Engine;
    let install_line = install_cmd
        .unwrap_or("apt-get update && apt-get install -y bubblewrap python3 libseccomp2");
    let workspace = &policy.workspace;
    let executor_b64 = base64::engine::general_purpose::STANDARD.encode(BWRAP_EXECUTOR_SCRIPT);
    let wrapped_b64 = executor_b64
        .as_bytes()
        .chunks(76)
        .map(|chunk| std::str::from_utf8(chunk).unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "#!/usr/bin/env sh\n\
set -eu\n\
\n\
# 1. Install Bubblewrap, Python 3, and libseccomp2\n\
{install_line}\n\
\n\
# 2. Prepare trusted root-owned sandbox directories and witness file\n\
install -d -o root -g root -m 0755 /var/lib/shellspan-sandbox /var/lib/shellspan-sandbox/rootfs /srv/shellspan-workspaces /usr/local/libexec\n\
printf 'shellspan-host-boundary\\n' > /var/lib/shellspan-sandbox/outside-probe\n\
chmod 0644 /var/lib/shellspan-sandbox/outside-probe\n\
\n\
# 3. Populate /var/lib/shellspan-sandbox/rootfs with a minimal read-only Linux rootfs\n\
#    containing /bin/sh, /usr/bin/python3, and OpenSSH sftp-server (e.g., via debootstrap/alpine-minirootfs).\n\
\n\
# 4. Mount dedicated nodev,nosuid filesystem at {workspace}\n\
install -d -o root -g root -m 0755 '{workspace}'\n\
# Example loopback ext4 mount (replace with your dedicated volume/partition in /etc/fstab):\n\
# mount -o loop,nodev,nosuid /var/lib/shellspan-sandbox/workspace.img '{workspace}'\n\
\n\
# 5. Install bundled shellspan-bwrap-v1 executor and register SSH subsystem\n\
base64 -d <<'SHELLSPAN_BWRAP_EOF' > /usr/local/libexec/shellspan-bwrap-v1\n\
{wrapped_b64}\n\
SHELLSPAN_BWRAP_EOF\n\
chown root:root /usr/local/libexec/shellspan-bwrap-v1\n\
chmod 0755 /usr/local/libexec/shellspan-bwrap-v1\n\
\n\
if ! grep -Eq '^[[:space:]]*Subsystem[[:space:]]+shellspan-bwrap-v1([[:space:]]|$)' /etc/ssh/sshd_config; then\n\
  printf '\\nSubsystem shellspan-bwrap-v1 /usr/local/libexec/shellspan-bwrap-v1\\n' >> /etc/ssh/sshd_config\n\
fi\n\
sshd -t && (systemctl reload sshd || systemctl reload ssh || service sshd reload || service ssh reload || rc-service sshd reload)\n"
    )
}

fn verify_client_readonly_workspace(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    policy: &Policy,
    control: &Control,
) -> bool {
    if control.check().is_err() {
        return false;
    }
    let Ok(connected) = crate::connection::connect_sftp(connection, None, Some(known_hosts)) else {
        return false;
    };
    let Ok(guard) = connected.lock() else {
        return false;
    };
    let path = Path::new(&policy.workspace);
    guard.sftp.stat(path).is_ok_and(|stat| stat.is_dir())
}

pub(crate) fn test_executor(
    connection: RemoteConnectionRequest,
    policy: &Policy,
    operation_id: String,
    known_hosts: &Path,
    flag: Arc<AtomicBool>,
) -> TestResult {
    use crate::models::{ConnectionPreflightStatus, ConnectionPreflightStepStatus as Step};
    let ssh = crate::connection::preflight_connection(
        connection.clone(),
        operation_id,
        known_hosts,
        &flag,
    );
    let control = Control::with_flag(Instant::now() + Duration::from_secs(25), flag);
    if !policy.mode.uses_bubblewrap() {
        let cancelled =
            control.is_cancelled() || ssh.status == ConnectionPreflightStatus::Cancelled;
        let workspace_ok = !cancelled
            && ssh.status == ConnectionPreflightStatus::Passed
            && (policy.workspace.is_empty()
                || verify_client_readonly_workspace(&connection, known_hosts, policy, &control));
        let step_status = if workspace_ok {
            Step::Passed
        } else if cancelled || ssh.status != ConnectionPreflightStatus::Passed {
            Step::Blocked
        } else {
            Step::Failed
        };
        return TestResult {
            passed: workspace_ok,
            cancelled,
            ssh,
            steps: vec![("workspaceRead", step_status)],
            protocol_version: None,
            package_missing: false,
            install_command: None,
            failure_reason: None,
            deploy_script: None,
        };
    }
    if policy.uses_lightweight_bwrap() {
        let cancelled =
            control.is_cancelled() || ssh.status == ConnectionPreflightStatus::Cancelled;
        let probe_report = if !cancelled && ssh.status == ConnectionPreflightStatus::Passed {
            setup(&connection, known_hosts, &control)
                .ok()
                .and_then(|session| {
                    let script = lightweight::build_lightweight_probe_script(policy);
                    run_ssh_exec_with_stdin(
                        &session.ssh.target,
                        "sh -s",
                        Some(script.as_bytes()),
                        &control,
                    )
                    .ok()
                    .and_then(|(_, out)| lightweight::parse_lightweight_probe_output(&out))
                })
        } else {
            None
        };
        let needs_proxy = policy.effective_network_policy().uses_proxy();
        let network_ok = probe_report
            .as_ref()
            .is_some_and(|r| !needs_proxy || r.python3);
        let raw_steps: [(&'static str, bool); 6] = match &probe_report {
            Some(r) => [
                ("linux", r.linux),
                ("bubblewrap", r.bubblewrap),
                ("sandboxStart", r.sandbox_start),
                ("workspaceRead", r.workspace_read),
                ("workspaceWrite", r.workspace_write),
                ("networkIsolation", network_ok),
            ],
            None => [
                ("linux", false),
                ("bubblewrap", false),
                ("sandboxStart", false),
                ("workspaceRead", false),
                ("workspaceWrite", false),
                ("networkIsolation", false),
            ],
        };
        let mut blocked = ssh.status != ConnectionPreflightStatus::Passed;
        let steps: Vec<(&'static str, Step)> = raw_steps
            .into_iter()
            .map(|(id, ok)| {
                let status = if ok {
                    Step::Passed
                } else if blocked || cancelled {
                    Step::Blocked
                } else {
                    blocked = true;
                    Step::Failed
                };
                (id, status)
            })
            .collect();
        let passed = !cancelled
            && ssh.status == ConnectionPreflightStatus::Passed
            && raw_steps.iter().all(|(_, ok)| *ok);
        let package_missing = probe_report
            .as_ref()
            .is_some_and(|r| r.linux && !r.bubblewrap);
        let install_cmd = if package_missing {
            probe_report
                .as_ref()
                .and_then(|r| r.package_manager.as_deref())
                .and_then(install_command)
        } else {
            None
        };
        let failure_reason = probe_report
            .as_ref()
            .filter(|r| r.linux && r.bubblewrap && !r.sandbox_start)
            .map(|r| {
                r.start_reason
                    .as_deref()
                    .and_then(SandboxFailureReason::from_wire)
                    .unwrap_or(SandboxFailureReason::SandboxLaunchFailed)
            });
        return TestResult {
            passed,
            cancelled,
            ssh,
            steps,
            protocol_version: None,
            package_missing,
            install_command: install_cmd,
            failure_reason,
            deploy_script: None,
        };
    }
    let verification = if ssh.status == ConnectionPreflightStatus::Passed {
        verify(&connection, known_hosts, policy, &control)
    } else {
        Verification::empty()
    };
    let cancelled = control.is_cancelled() || ssh.status == ConnectionPreflightStatus::Cancelled;
    let mut blocked = ssh.status != ConnectionPreflightStatus::Passed;
    let steps: Vec<(&'static str, Step)> = verification
        .steps()
        .map(|(id, passed)| {
            let status = if passed {
                Step::Passed
            } else if blocked || cancelled {
                Step::Blocked
            } else {
                blocked = true;
                Step::Failed
            };
            (id, status)
        })
        .collect();
    let passed = !cancelled && verification.verified().is_ok();
    let sandbox_start_failed = steps
        .iter()
        .any(|(id, status)| *id == "sandboxStart" && *status == Step::Failed);
    let failure_reason = if passed || cancelled {
        None
    } else {
        verification.failure_reason.or_else(|| {
            if !sandbox_start_failed {
                return None;
            }
            Some(fallback_l3_failure_reason(
                &connection.username,
                verification.diagnostics_supported,
            ))
        })
    };
    let deploy_script =
        (!cancelled && !passed).then(|| deployment_script(policy, verification.install_command));
    TestResult {
        passed,
        cancelled,
        ssh,
        steps,
        protocol_version: verification.protocol_version,
        package_missing: verification.package_missing(),
        install_command: verification.install_command,
        failure_reason,
        deploy_script,
    }
}

const MAX_DEPLOY_OUTPUT_BYTES: usize = 32 * 1024;
const DEPLOY_TIMEOUT: Duration = Duration::from_secs(120);
const STAGE_SCRIPT_TIMEOUT: Duration = Duration::from_secs(25);
const STAGED_SCRIPT_PREFIX: &str = "/tmp/shellspan-sandbox-setup.";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeployResult {
    pub(crate) succeeded: bool,
    pub(crate) root_required: bool,
    pub(crate) cancelled: bool,
    pub(crate) exit_code: Option<i32>,
    pub(crate) output: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) report: Option<TestResult>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StagedDeployScriptResult {
    pub(crate) remote_path: String,
    pub(crate) command: String,
    pub(crate) requires_sudo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) fallback_command: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct DeployProbe {
    pub(crate) is_root: bool,
    pub(crate) sudo_noninteractive: bool,
    pub(crate) install_command: Option<&'static str>,
}

fn noninteractive_install_command(manager: &str) -> Option<&'static str> {
    match manager {
        "apt-get" => {
            Some("DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y bubblewrap python3 libseccomp2")
        }
        "apk" => Some("apk add --no-cache bubblewrap python3 libseccomp"),
        "dnf" => Some("dnf install -y bubblewrap python3 libseccomp"),
        "zypper" => Some("zypper --non-interactive install bubblewrap python3 libseccomp2"),
        "pacman" => Some("pacman -Sy --noconfirm bubblewrap python libseccomp"),
        _ => None,
    }
}

fn interactive_l3_install_command(manager: &str) -> Option<&'static str> {
    match manager {
        "apt-get" => Some("apt-get update && apt-get install -y bubblewrap python3 libseccomp2"),
        "apk" => Some("apk add --no-cache bubblewrap python3 libseccomp"),
        "dnf" => Some("dnf install -y bubblewrap python3 libseccomp"),
        "zypper" => Some("zypper --non-interactive install bubblewrap python3 libseccomp2"),
        "pacman" => Some("pacman -Sy --noconfirm bubblewrap python libseccomp"),
        _ => None,
    }
}

pub(crate) fn is_valid_staged_script_path(path: &str) -> bool {
    let Some(suffix) = path.strip_prefix(STAGED_SCRIPT_PREFIX) else {
        return false;
    };
    (6..=32).contains(&suffix.len())
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

pub(crate) fn format_staged_deploy_command(
    remote_path: &str,
    requires_sudo: bool,
) -> Result<String, String> {
    if !is_valid_staged_script_path(remote_path) {
        return Err("SANDBOX_STAGE_SCRIPT_INVALID_PATH".into());
    }
    Ok(if requires_sudo {
        format!("sudo sh {remote_path}")
    } else {
        format!("sh {remote_path}")
    })
}

pub(crate) fn format_staged_su_command(remote_path: &str) -> Result<String, String> {
    if !is_valid_staged_script_path(remote_path) {
        return Err("SANDBOX_STAGE_SCRIPT_INVALID_PATH".into());
    }
    Ok(format!("su - root -c 'sh {remote_path}'"))
}

pub(crate) fn parse_stage_sudo_binary(output: &str) -> bool {
    for line in output.lines() {
        if let Some(value) = line.trim().strip_prefix("SUDO_BIN=") {
            return value.trim() != "0";
        }
    }
    true
}

pub(crate) fn build_staged_deploy_commands(
    remote_path: &str,
    requires_sudo: bool,
    sudo_bin_available: bool,
) -> Result<(String, Option<String>), String> {
    if !requires_sudo {
        return Ok((format_staged_deploy_command(remote_path, false)?, None));
    }
    let su_cmd = format_staged_su_command(remote_path)?;
    if !sudo_bin_available {
        return Ok((su_cmd, None));
    }
    Ok((
        format_staged_deploy_command(remote_path, true)?,
        Some(su_cmd),
    ))
}

pub(crate) fn parse_stage_deploy_script_output(output: &str) -> Option<(String, bool)> {
    let mut path: Option<&str> = None;
    let mut uid: Option<&str> = None;
    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(value) = trimmed.strip_prefix("PATH=") {
            path = Some(value.trim());
        } else if let Some(value) = trimmed.strip_prefix("UID=") {
            uid = Some(value.trim());
        }
    }
    let remote_path = path?;
    if !is_valid_staged_script_path(remote_path) {
        return None;
    }
    let requires_sudo = uid.map(|value| value != "0").unwrap_or(true);
    Some((remote_path.to_owned(), requires_sudo))
}

fn parse_stage_package_manager(output: &str) -> Option<&'static str> {
    for line in output.lines() {
        if let Some(pkg) = line.trim().strip_prefix("PKG=") {
            let pkg = pkg.trim();
            if let Some(cmd) = interactive_l3_install_command(pkg) {
                return Some(cmd);
            }
        }
    }
    None
}

pub(crate) fn parse_deploy_probe_output(output: &str) -> DeployProbe {
    let mut is_root = false;
    let mut sudo_noninteractive = false;
    let mut manager: Option<&str> = None;
    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(uid) = trimmed.strip_prefix("UID=") {
            is_root = uid.trim() == "0";
        } else if trimmed == "SUDO=1" {
            sudo_noninteractive = true;
        } else if let Some(pkg) = trimmed.strip_prefix("PKG=") {
            let pkg = pkg.trim();
            if !pkg.is_empty() && pkg != "none" {
                manager = Some(pkg);
            }
        }
    }
    DeployProbe {
        is_root,
        sudo_noninteractive,
        install_command: manager.and_then(noninteractive_install_command),
    }
}

fn run_ssh_exec_with_stdin(
    session: &ssh2::Session,
    command: &str,
    stdin_payload: Option<&[u8]>,
    control: &Control,
) -> Result<(i32, String), String> {
    control.check()?;
    session.set_blocking(true);
    session.set_timeout(
        control
            .deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .clamp(1, 5000) as u32,
    );
    let mut channel = session
        .channel_session()
        .map_err(|error| format!("SANDBOX_DEPLOY_CHANNEL_FAILED: {error}"))?;
    let _ = channel.handle_extended_data(ssh2::ExtendedData::Merge);
    channel
        .exec(command)
        .map_err(|error| format!("SANDBOX_DEPLOY_EXEC_FAILED: {error}"))?;
    session.set_blocking(false);

    let mut output = Vec::new();
    let mut buf = [0_u8; 4096];
    let mut truncated = false;
    let mut drain_once =
        |channel: &mut ssh2::Channel, output: &mut Vec<u8>, truncated: &mut bool| {
            while let Ok(n) = channel.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if output.len() < MAX_DEPLOY_OUTPUT_BYTES {
                    let keep = (MAX_DEPLOY_OUTPUT_BYTES - output.len()).min(n);
                    output.extend_from_slice(&buf[..keep]);
                    if keep < n {
                        *truncated = true;
                    }
                } else {
                    *truncated = true;
                }
            }
        };

    if let Some(mut remaining) = stdin_payload {
        while !remaining.is_empty() {
            control.check()?;
            match channel.write(remaining) {
                Ok(n) if n > 0 => remaining = &remaining[n..],
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    drain_once(&mut channel, &mut output, &mut truncated);
                    std::thread::sleep(POLL);
                }
                _ => return Err("SANDBOX_DEPLOY_WRITE_FAILED".into()),
            }
        }
        loop {
            control.check()?;
            match channel.send_eof() {
                Ok(()) => break,
                Err(error) if error.code() == ssh2::ErrorCode::Session(-37) => {
                    drain_once(&mut channel, &mut output, &mut truncated);
                    std::thread::sleep(POLL);
                }
                Err(_) => break,
            }
        }
    }

    loop {
        control.check()?;
        match channel.read(&mut buf) {
            Ok(0) => {
                if channel.eof() {
                    break;
                }
                std::thread::sleep(POLL);
            }
            Ok(n) => {
                if output.len() < MAX_DEPLOY_OUTPUT_BYTES {
                    let keep = (MAX_DEPLOY_OUTPUT_BYTES - output.len()).min(n);
                    output.extend_from_slice(&buf[..keep]);
                    if keep < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                if channel.eof() {
                    break;
                }
                std::thread::sleep(POLL);
            }
            Err(_) => break,
        }
    }

    session.set_blocking(true);
    let _ = channel.wait_close();
    let exit_code = channel.exit_status().unwrap_or(-1);
    let mut text = String::from_utf8_lossy(&output).into_owned();
    if truncated {
        text.push_str("\n...[output truncated]");
    }
    Ok((exit_code, text))
}

pub(crate) fn deploy_executor(
    profile_id: &str,
    connection: RemoteConnectionRequest,
    policy: &Policy,
    operation_id: String,
    known_hosts: &Path,
    flag: Arc<AtomicBool>,
) -> DeployResult {
    let control = Control::with_flag(Instant::now() + DEPLOY_TIMEOUT, Arc::clone(&flag));
    if control.is_cancelled() {
        return DeployResult {
            succeeded: false,
            root_required: false,
            cancelled: true,
            exit_code: None,
            output: String::new(),
            report: None,
        };
    }
    let session = match setup(&connection, known_hosts, &control) {
        Ok(session) => session,
        Err(error) => {
            return DeployResult {
                succeeded: false,
                root_required: false,
                cancelled: control.is_cancelled(),
                exit_code: None,
                output: error,
                report: None,
            };
        }
    };

    let probe_cmd = "printf 'UID=%s\\n' \"$(id -u)\"; \
        if sudo -n true >/dev/null 2>&1; then printf 'SUDO=1\\n'; else printf 'SUDO=0\\n'; fi; \
        for mgr in apt-get dnf zypper pacman apk; do \
          if command -v \"$mgr\" >/dev/null 2>&1; then printf 'PKG=%s\\n' \"$mgr\"; break; fi; \
        done";
    let probe_output = match run_ssh_exec_with_stdin(&session.ssh.target, probe_cmd, None, &control)
    {
        Ok((_, out)) => out,
        Err(error) => {
            return DeployResult {
                succeeded: false,
                root_required: false,
                cancelled: control.is_cancelled(),
                exit_code: None,
                output: error,
                report: None,
            };
        }
    };
    let probe = parse_deploy_probe_output(&probe_output);
    if !probe.is_root && !probe.sudo_noninteractive {
        return DeployResult {
            succeeded: false,
            root_required: true,
            cancelled: false,
            exit_code: None,
            output: "REMOTE_SANDBOX_ROOT_REQUIRED: root or passwordless sudo is required for one-click install; use Open Host Terminal instead.".into(),
            report: None,
        };
    }

    let script = deployment_script(policy, probe.install_command);
    let exec_cmd = if probe.is_root {
        "sh -s"
    } else {
        "sudo -n sh -s"
    };
    let (exit_code, output) = match run_ssh_exec_with_stdin(
        &session.ssh.target,
        exec_cmd,
        Some(script.as_bytes()),
        &control,
    ) {
        Ok(res) => res,
        Err(error) => {
            return DeployResult {
                succeeded: false,
                root_required: false,
                cancelled: control.is_cancelled(),
                exit_code: None,
                output: error,
                report: None,
            };
        }
    };

    drop(session);
    invalidate_verify_cache(profile_id);

    if control.is_cancelled() {
        return DeployResult {
            succeeded: false,
            root_required: false,
            cancelled: true,
            exit_code: Some(exit_code),
            output,
            report: None,
        };
    }

    let report = if exit_code == 0 {
        Some(test_executor(
            connection,
            policy,
            operation_id,
            known_hosts,
            flag,
        ))
    } else {
        None
    };
    let succeeded = exit_code == 0 && report.as_ref().is_some_and(|r| r.passed);
    DeployResult {
        succeeded,
        root_required: false,
        cancelled: false,
        exit_code: Some(exit_code),
        output,
        report,
    }
}

pub(crate) fn stage_deploy_script(
    connection: RemoteConnectionRequest,
    policy: &Policy,
    known_hosts: &Path,
    flag: Arc<AtomicBool>,
) -> Result<StagedDeployScriptResult, String> {
    policy.validate()?;
    if !policy.uses_l3_subsystem() {
        return Err("SANDBOX_DEPLOY_REQUIRES_BUBBLEWRAP_MODE".into());
    }
    let control = Control::with_flag(Instant::now() + STAGE_SCRIPT_TIMEOUT, flag);
    control.check()?;
    let session = setup(&connection, known_hosts, &control)?;

    let pkg_probe_cmd = "for mgr in apt-get dnf zypper pacman apk; do \
        if command -v \"$mgr\" >/dev/null 2>&1; then printf 'PKG=%s\\n' \"$mgr\"; break; fi; \
        done";
    let install_cmd = run_ssh_exec_with_stdin(&session.ssh.target, pkg_probe_cmd, None, &control)
        .ok()
        .and_then(|(_, out)| parse_stage_package_manager(&out));
    control.check()?;

    let script = deployment_script(policy, install_cmd);
    let stage_cmd = "umask 077 && tmp=$(mktemp /tmp/shellspan-sandbox-setup.XXXXXX) || exit 1; \
        if cat > \"$tmp\" && chmod 0700 \"$tmp\"; then \
          SUDO_BIN=0; command -v sudo >/dev/null 2>&1 && SUDO_BIN=1; \
          printf 'PATH=%s\\nUID=%s\\nSUDO_BIN=%s\\n' \"$tmp\" \"$(id -u)\" \"$SUDO_BIN\"; \
        else \
          rm -f \"$tmp\"; exit 1; \
        fi";
    let (exit_code, raw_output) = run_ssh_exec_with_stdin(
        &session.ssh.target,
        stage_cmd,
        Some(script.as_bytes()),
        &control,
    )?;
    drop(session);
    if exit_code != 0 {
        let secrets = crate::execution::known_connection_secret_values(&connection);
        let (clean, _) = crate::execution::redact_sensitive_output(&raw_output, &secrets);
        let detail = clean.trim();
        return Err(if detail.is_empty() {
            format!("SANDBOX_STAGE_SCRIPT_FAILED: stage exited with code {exit_code}")
        } else {
            format!("SANDBOX_STAGE_SCRIPT_FAILED: {detail}")
        });
    }
    let (remote_path, requires_sudo) = parse_stage_deploy_script_output(&raw_output)
        .ok_or_else(|| "SANDBOX_STAGE_SCRIPT_INVALID_PATH".to_owned())?;
    let sudo_bin_available = parse_stage_sudo_binary(&raw_output);
    let (command, fallback_command) =
        build_staged_deploy_commands(&remote_path, requires_sudo, sudo_bin_available)?;
    Ok(StagedDeployScriptResult {
        remote_path,
        command,
        requires_sudo,
        fallback_command,
    })
}

pub(crate) fn create_lightweight_workspace(
    connection: RemoteConnectionRequest,
    policy: &Policy,
    operation_id: String,
    known_hosts: &Path,
    flag: Arc<AtomicBool>,
) -> Result<TestResult, String> {
    policy.validate()?;
    if !policy.uses_lightweight_bwrap() {
        return Err("SANDBOX_CREATE_WORKSPACE_REQUIRES_LIGHTWEIGHT_MODE".into());
    }
    let control = Control::with_flag(Instant::now() + Duration::from_secs(20), flag.clone());
    control.check()?;
    let session = setup(&connection, known_hosts, &control)?;
    let cmd = format!(
        "mkdir -p -- {}",
        lightweight::shell_quote(&policy.workspace)
    );
    let (exit_code, raw_output) =
        run_ssh_exec_with_stdin(&session.ssh.target, &cmd, None, &control)?;
    drop(session);
    if exit_code != 0 {
        let secrets = crate::execution::known_connection_secret_values(&connection);
        let (clean, _) = crate::execution::redact_sensitive_output(&raw_output, &secrets);
        let detail = clean.trim();
        return Err(if detail.is_empty() {
            format!("SANDBOX_WORKSPACE_CREATE_FAILED: mkdir exited with code {exit_code}")
        } else {
            format!("SANDBOX_WORKSPACE_CREATE_FAILED: {detail}")
        });
    }
    Ok(test_executor(
        connection,
        policy,
        operation_id,
        known_hosts,
        flag,
    ))
}

const MAX_EXEC_STDOUT_BYTES: usize = 256 * 1024;
const MAX_EXEC_STDERR_BYTES: usize = 64 * 1024;

fn run_ssh_exec_split_streams(
    session: &ssh2::Session,
    command: &str,
    stdin_payload: Option<&[u8]>,
    control: &Control,
) -> Result<(CommandState, i32, String, String, bool), String> {
    control.check()?;
    session.set_blocking(true);
    session.set_timeout(
        control
            .deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .clamp(1, 5000) as u32,
    );
    let mut channel = session
        .channel_session()
        .map_err(|error| format!("SANDBOX_EXEC_CHANNEL_FAILED: {error}"))?;
    channel
        .exec(command)
        .map_err(|error| format!("SANDBOX_EXEC_FAILED: {error}"))?;
    session.set_blocking(false);

    let mut stdout_buf = Vec::new();
    let mut stderr_buf = Vec::new();
    let mut truncated = false;
    let mut scratch = [0_u8; 4096];

    let drain = |channel: &mut ssh2::Channel,
                 stdout_buf: &mut Vec<u8>,
                 stderr_buf: &mut Vec<u8>,
                 truncated: &mut bool,
                 scratch: &mut [u8; 4096]| {
        while let Ok(n) = channel.read(scratch) {
            if n == 0 {
                break;
            }
            if stdout_buf.len() < MAX_EXEC_STDOUT_BYTES {
                let keep = (MAX_EXEC_STDOUT_BYTES - stdout_buf.len()).min(n);
                stdout_buf.extend_from_slice(&scratch[..keep]);
                if keep < n {
                    *truncated = true;
                }
            } else {
                *truncated = true;
            }
        }
        while let Ok(n) = channel.stderr().read(scratch) {
            if n == 0 {
                break;
            }
            if stderr_buf.len() < MAX_EXEC_STDERR_BYTES {
                let keep = (MAX_EXEC_STDERR_BYTES - stderr_buf.len()).min(n);
                stderr_buf.extend_from_slice(&scratch[..keep]);
                if keep < n {
                    *truncated = true;
                }
            } else {
                *truncated = true;
            }
        }
    };

    if let Some(mut remaining) = stdin_payload {
        while !remaining.is_empty() {
            if control.is_cancelled() || Instant::now() >= control.deadline {
                let _ = channel.close();
                return Ok((
                    if control.is_cancelled() {
                        CommandState::Cancelled
                    } else {
                        CommandState::TimedOut
                    },
                    124,
                    String::from_utf8_lossy(&stdout_buf).into_owned(),
                    String::from_utf8_lossy(&stderr_buf).into_owned(),
                    truncated,
                ));
            }
            match channel.write(remaining) {
                Ok(n) if n > 0 => remaining = &remaining[n..],
                Err(err) if err.kind() == ErrorKind::WouldBlock => {
                    drain(
                        &mut channel,
                        &mut stdout_buf,
                        &mut stderr_buf,
                        &mut truncated,
                        &mut scratch,
                    );
                    std::thread::sleep(POLL);
                }
                _ => return Err("SANDBOX_EXEC_WRITE_FAILED".into()),
            }
        }
        loop {
            if control.is_cancelled() || Instant::now() >= control.deadline {
                break;
            }
            match channel.send_eof() {
                Ok(()) => break,
                Err(err) if err.code() == ssh2::ErrorCode::Session(-37) => {
                    drain(
                        &mut channel,
                        &mut stdout_buf,
                        &mut stderr_buf,
                        &mut truncated,
                        &mut scratch,
                    );
                    std::thread::sleep(POLL);
                }
                Err(_) => break,
            }
        }
    }

    loop {
        if control.is_cancelled() || Instant::now() >= control.deadline {
            let _ = channel.send_eof();
            let _ = channel.close();
            return Ok((
                if control.is_cancelled() {
                    CommandState::Cancelled
                } else {
                    CommandState::TimedOut
                },
                124,
                String::from_utf8_lossy(&stdout_buf).into_owned(),
                String::from_utf8_lossy(&stderr_buf).into_owned(),
                truncated,
            ));
        }
        drain(
            &mut channel,
            &mut stdout_buf,
            &mut stderr_buf,
            &mut truncated,
            &mut scratch,
        );
        if channel.eof() {
            break;
        }
        std::thread::sleep(POLL);
    }

    session.set_blocking(true);
    session.set_timeout(2000);
    let _ = channel.wait_eof();
    let _ = channel.wait_close();
    let exit_code = channel.exit_status().unwrap_or(1).clamp(0, 255);
    let state = if exit_code == 124 && Instant::now() >= control.deadline {
        CommandState::TimedOut
    } else {
        CommandState::Exited
    };
    Ok((
        state,
        exit_code,
        String::from_utf8_lossy(&stdout_buf).into_owned(),
        String::from_utf8_lossy(&stderr_buf).into_owned(),
        truncated,
    ))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_command(
    db: &Database,
    binding: &Binding,
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    command: &str,
    timeout: Duration,
    cancellation: &CancellationToken,
    extra_domains: &[String],
) -> CommandOutcome {
    let mut attempted = false;
    let result = (|| -> Result<CommandOutcome, String> {
        let control = Control::new(
            Instant::now() + Duration::from_secs(25),
            cancellation.clone(),
        );
        let policy = binding
            .state
            .policy
            .as_ref()
            .ok_or("SANDBOX_POLICY_CHANGED")?;
        if policy.mode == Mode::ClientReadOnly
            && !crate::agent_runtime::is_safe_remote_readonly_command_in_scope(
                command,
                &policy.workspace,
            )
        {
            return Err(
                "SANDBOX_TOOL_UNAVAILABLE: read-only diagnostics mode only allows verified read-only diagnostic commands"
                    .into(),
            );
        }
        binding.check(db, known_hosts)?;
        let session = setup(connection, known_hosts, &control)?;
        let secrets = crate::execution::known_connection_secret_values(connection);

        if matches!(policy.mode, Mode::ClientReadOnly | Mode::GuardedOps) {
            let exec_control = Control::new(
                Instant::now() + timeout + Duration::from_secs(3),
                cancellation.clone(),
            );
            let secs = timeout.as_secs().max(1);
            let cmd_q = lightweight::shell_quote(command);
            let cd_prefix = if !policy.workspace.is_empty() && policy.workspace != "/" {
                format!("cd {} && ", lightweight::shell_quote(&policy.workspace))
            } else {
                String::new()
            };
            let wrapped = format!(
                "{cd_prefix}if command -v timeout >/dev/null 2>&1; then exec timeout -k 3 {secs} /bin/sh -c {cmd_q}; else exec /bin/sh -c {cmd_q}; fi"
            );
            let outcome = binding.write(db, known_hosts, || {
                attempted = true;
                run_ssh_exec_split_streams(&session.ssh.target, &wrapped, None, &exec_control)
            })??;
            let (state, exit_code, raw_stdout, raw_stderr, truncated) = outcome;
            let (stdout, c1) = crate::execution::redact_sensitive_output(&raw_stdout, &secrets);
            let (stderr, c2) = crate::execution::redact_sensitive_output(&raw_stderr, &secrets);
            return Ok(CommandOutcome::Confirmed {
                state,
                exit_code,
                stdout,
                stderr,
                truncated,
                redacted_count: c1 + c2,
                blocked_domains: Vec::new(),
            });
        }

        if policy.uses_lightweight_bwrap() {
            let effective_net = policy
                .effective_network_policy()
                .with_extra_domains(extra_domains);
            let exec_control = Control::new(
                Instant::now() + timeout + Duration::from_secs(5),
                cancellation.clone(),
            );
            let (script, sentinel_nonce) = if effective_net.uses_proxy() {
                let nonce = uuid::Uuid::new_v4().simple().to_string();
                let rules = effective_net.effective_rules();
                (
                    lightweight::build_allowlist_bwrap_script(
                        &policy.workspace,
                        command,
                        &rules,
                        timeout,
                        &nonce,
                    ),
                    Some(nonce),
                )
            } else {
                (
                    lightweight::build_offline_bwrap_script(&policy.workspace, command, timeout),
                    None,
                )
            };
            let outcome = binding.write(db, known_hosts, || {
                attempted = true;
                run_ssh_exec_split_streams(
                    &session.ssh.target,
                    "sh -s",
                    Some(script.as_bytes()),
                    &exec_control,
                )
            })??;
            let (state, exit_code, raw_stdout, raw_stderr, truncated) = outcome;
            let (clean_stderr, blocked_domains) = match sentinel_nonce {
                Some(nonce) => lightweight::extract_blocked_domains(&raw_stderr, &nonce),
                None => (raw_stderr, Vec::new()),
            };
            let (stdout, c1) = crate::execution::redact_sensitive_output(&raw_stdout, &secrets);
            let (stderr, c2) = crate::execution::redact_sensitive_output(&clean_stderr, &secrets);
            return Ok(CommandOutcome::Confirmed {
                state,
                exit_code,
                stdout,
                stderr,
                truncated,
                redacted_count: c1 + c2,
                blocked_domains,
            });
        }

        ensure_verified(&session.ssh.target, binding, policy, &control)?;
        let mut channel = open_channel(&session.ssh.target, &control)?;
        send_frame(
            &mut channel,
            &control,
            &policy.request("command"),
            |c, b| Ok(c.write(b)),
        )?;
        let Reply::Ready { receipt } = read_frame(&mut channel, &control, &mut Vec::new())? else {
            invalidate_verify_cache(&binding.profile_id);
            return Err("SANDBOX_EXECUTOR_NOT_READY".into());
        };
        if receipt.len() != 32 || !receipt.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("SANDBOX_INVALID_RECEIPT".into());
        }
        send_frame(
            &mut channel,
            &control,
            &json!({"receipt":receipt,"command":command,"timeoutMs":timeout.as_millis()}),
            |c, b| {
                binding.write(db, known_hosts, || {
                    if control.check().is_err() {
                        return Err(ErrorKind::Interrupted.into());
                    }
                    attempted = true;
                    c.write(b)
                })
            },
        )?;
        let control = Control::new(
            Instant::now() + timeout + Duration::from_secs(3),
            cancellation.clone(),
        );
        let mut frame = Vec::new();
        let reply = match read_frame(&mut channel, &control, &mut frame) {
            result @ Ok(_) => result?,
            Err(_) if cancellation.is_cancelled() || Instant::now() >= control.deadline => {
                let grace = Control::new(
                    Instant::now() + Duration::from_secs(3),
                    CancellationToken::new(),
                );
                while grace.check().is_ok() {
                    match channel.send_eof() {
                        Ok(()) => break,
                        Err(e)
                            if e.code()
                                == ssh2::ErrorCode::Session(libssh2_sys::LIBSSH2_ERROR_EAGAIN) =>
                        {
                            std::thread::sleep(POLL)
                        }
                        Err(_) => break,
                    }
                }
                read_frame(&mut channel, &grace, &mut frame)?
            }
            Err(e) => return Err(e),
        };
        if matches!(&reply, Reply::Unstarted { receipt: returned } if returned == &receipt) {
            invalidate_verify_cache(&binding.profile_id);
            return Ok(CommandOutcome::NotStarted(
                "SANDBOX_START_FAILED: Bubblewrap could not start the command".into(),
            ));
        }
        let Reply::Completed {
            receipt: returned,
            state,
            exit_code,
            stdout,
            stderr,
            truncated,
        } = reply
        else {
            invalidate_verify_cache(&binding.profile_id);
            return Err("SANDBOX_RESULT_UNCONFIRMED".into());
        };
        if returned != receipt || !(0..=255).contains(&exit_code) {
            return Err("SANDBOX_INVALID_RESULT".into());
        }
        let decode = |encoded: &str, max: usize| -> Result<(String, usize), String> {
            let data = STANDARD
                .decode(encoded)
                .map_err(|_| "SANDBOX_INVALID_OUTPUT")?;
            if data.len() > max {
                return Err("SANDBOX_OUTPUT_LIMIT".into());
            }
            Ok(crate::execution::redact_sensitive_output(
                &String::from_utf8_lossy(&data),
                &secrets,
            ))
        };
        let (stdout, c1) = decode(&stdout, 256 * 1024)?;
        let (stderr, c2) = decode(&stderr, 64 * 1024)?;
        Ok(CommandOutcome::Confirmed {
            state,
            exit_code,
            stdout,
            stderr,
            truncated,
            redacted_count: c1 + c2,
            blocked_domains: Vec::new(),
        })
    })();
    match result {
        Ok(result) => result,
        Err(_) if attempted => CommandOutcome::Uncertain,
        Err(error) => CommandOutcome::NotStarted(error),
    }
}
