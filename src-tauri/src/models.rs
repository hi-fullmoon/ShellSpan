use crossbeam_channel::{Receiver as EventReceiver, Sender as EventSender};
use log::warn;
use serde::{Deserialize, Serialize};
use ssh2::{Session, Sftp};
use std::{
    cell::Cell,
    collections::{HashMap, VecDeque},
    fmt,
    sync::{
        atomic::{AtomicBool, Ordering as AtomicOrdering},
        mpsc::Sender as StandardSender,
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Runtime};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionSummary {
    pub(crate) session_id: String,
    pub(crate) title: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) terminal_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) terminal_generation: Option<u64>,
    pub(crate) pty_info: SessionPtyInfo,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalSandboxPtyBinding {
    pub(crate) agent_session_id: String,
    pub(crate) kind: crate::agent_runtime::LocalSandboxKind,
    pub(crate) workspace_root: String,
    pub(crate) policy_digest: String,
    pub(crate) network_mode: crate::agent_runtime::SandboxNetworkMode,
    #[serde(default)]
    pub(crate) allowed_domains: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionPtyInfo {
    /// Windows child is held until the listener/viewport startup handshake.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) deferred_startup: Option<bool>,
    pub(crate) transport_kind: crate::terminal_broker::TerminalTransportKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) windows_build_number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) input_mode: Option<crate::terminal_command::protocol::InputMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) native_display_binding: Option<crate::terminal_command::protocol::DisplayBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) local_profile: Option<LocalTerminalProfile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) sandbox_binding: Option<LocalSandboxPtyBinding>,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LocalTerminalProfile {
    ShellSpanBash,
}

impl SessionPtyInfo {
    pub(crate) fn local() -> Self {
        Self {
            deferred_startup: cfg!(windows).then_some(true),
            input_mode: None,
            native_display_binding: None,
            local_profile: None,
            sandbox_binding: None,
            transport_kind: if cfg!(windows) {
                crate::terminal_broker::TerminalTransportKind::WindowsConPty
            } else {
                crate::terminal_broker::TerminalTransportKind::LocalPty
            },
            // sysinfo reads Windows' CurrentBuildNumber; never infer a modern
            // ConPTY version from the frontend host or an SSH destination.
            windows_build_number: if cfg!(windows) {
                sysinfo::System::kernel_version()
                    .and_then(|version| version.parse::<u32>().ok())
                    .filter(|build| *build > 0)
            } else {
                None
            },
        }
    }

    pub(crate) fn ssh() -> Self {
        Self {
            deferred_startup: None,
            input_mode: None,
            native_display_binding: None,
            local_profile: None,
            sandbox_binding: None,
            transport_kind: crate::terminal_broker::TerminalTransportKind::SshPty,
            windows_build_number: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PortForwardKind {
    Local,
    Remote,
    Dynamic,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortForwardConfig {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) kind: PortForwardKind,
    pub(crate) local_port: u16,
    #[serde(default)]
    pub(crate) remote_host: String,
    #[serde(default)]
    pub(crate) remote_port: u16,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PortForwardStartMode {
    Manual,
    Auto,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortForwardStartRequest {
    pub(crate) operation_id: String,
    pub(crate) profile_id: String,
    pub(crate) mode: PortForwardStartMode,
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) forward: PortForwardConfig,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JumpHostConfig {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) auth_method: AuthMethod,
    pub(crate) password: Option<String>,
    pub(crate) keychain_key_id: Option<String>,
    #[serde(default)]
    pub(crate) private_key_data: Option<String>,
    pub(crate) passphrase: Option<String>,
}

// Hand-written Debug that redacts secrets, mirroring the redaction used by
// summarize_remote_connection_request (secrets reported as "***" when set).
impl fmt::Debug for JumpHostConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JumpHostConfig")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("auth_method", &self.auth_method)
            .field("password", &redact_secret(&self.password))
            .field("keychain_key_id", &self.keychain_key_id)
            .field("private_key_data", &redact_secret(&self.private_key_data))
            .field("passphrase", &redact_secret(&self.passphrase))
            .finish()
    }
}

fn redact_secret(value: &Option<String>) -> Option<&'static str> {
    value.as_ref().map(|_| "***")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionCreateRequest {
    #[serde(default)]
    pub(crate) native_input_protocol: Option<String>,
    #[serde(default)]
    pub(crate) initial_directory: Option<String>,
    #[serde(default)]
    pub(crate) operation_id: Option<String>,
    pub(crate) name: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) auth_method: AuthMethod,
    pub(crate) password: Option<String>,
    pub(crate) keychain_key_id: Option<String>,
    #[serde(default)]
    pub(crate) private_key_data: Option<String>,
    pub(crate) passphrase: Option<String>,
    #[serde(default)]
    pub(crate) identity_files: Option<Vec<String>>,
    pub(crate) terminal_cols: u32,
    pub(crate) terminal_rows: u32,
    pub(crate) jump_host: Option<JumpHostConfig>,
    #[serde(default)]
    pub(crate) transport_mode: SshTransportMode,
    #[serde(default)]
    pub(crate) openssh_alias: Option<String>,
    #[serde(default)]
    pub(crate) remote_helper_mode: RemoteHelperMode,
    #[serde(default)]
    pub(crate) persistent_session: bool,
    #[serde(default)]
    pub(crate) persistent_session_name: Option<String>,
    /// Ephemeral transport identity used only to reconnect a broker-owned
    /// terminal record. It is never written to the terminal workspace.
    #[serde(default)]
    pub(crate) replaces_session_id: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteConnectionRequest {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) auth_method: AuthMethod,
    pub(crate) password: Option<String>,
    pub(crate) keychain_key_id: Option<String>,
    #[serde(default)]
    pub(crate) private_key_data: Option<String>,
    pub(crate) passphrase: Option<String>,
    #[serde(default)]
    pub(crate) identity_files: Option<Vec<String>>,
    pub(crate) jump_host: Option<JumpHostConfig>,
    #[serde(default)]
    pub(crate) transport_mode: SshTransportMode,
    #[serde(default)]
    pub(crate) openssh_alias: Option<String>,
    #[serde(default)]
    pub(crate) remote_helper_mode: RemoteHelperMode,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionPreflightRequest {
    pub(crate) operation_id: String,
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ConnectionPreflightStepId {
    Dns,
    Tcp,
    JumpHostKey,
    JumpAuthentication,
    JumpTunnel,
    HostKey,
    Authentication,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ConnectionPreflightStepStatus {
    Passed,
    Warning,
    Failed,
    Blocked,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionPreflightStep {
    pub(crate) id: ConnectionPreflightStepId,
    pub(crate) status: ConnectionPreflightStepStatus,
    pub(crate) detail: String,
    pub(crate) host: Option<String>,
    pub(crate) port: Option<u16>,
    pub(crate) fingerprint: Option<String>,
    pub(crate) trustable: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ConnectionPreflightStatus {
    Passed,
    Attention,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionPreflightResult {
    pub(crate) operation_id: String,
    pub(crate) status: ConnectionPreflightStatus,
    pub(crate) checked_at: i64,
    pub(crate) steps: Vec<ConnectionPreflightStep>,
}

// Hand-written Debug that redacts secrets, mirroring the redaction used by
// summarize_remote_connection_request (secrets reported as "***" when set).
impl fmt::Debug for RemoteConnectionRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteConnectionRequest")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("auth_method", &self.auth_method)
            .field("password", &redact_secret(&self.password))
            .field("keychain_key_id", &self.keychain_key_id)
            .field("private_key_data", &redact_secret(&self.private_key_data))
            .field("passphrase", &redact_secret(&self.passphrase))
            .field("identity_files", &self.identity_files)
            .field("jump_host", &self.jump_host)
            .field("transport_mode", &self.transport_mode)
            .field("openssh_alias", &self.openssh_alias)
            .field("remote_helper_mode", &self.remote_helper_mode)
            .finish()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteDirectoryRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) path: Option<String>,
    pub(crate) request_key: String,
    pub(crate) request_id: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteEntryOwnersRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) request_key: String,
    pub(crate) request_id: u64,
    #[serde(default)]
    pub(crate) owner_ids: Vec<u32>,
    #[serde(default)]
    pub(crate) group_ids: Vec<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteEntryOwners {
    pub(crate) owner_names: HashMap<u32, String>,
    pub(crate) group_names: HashMap<u32, String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateRemoteEntryRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) parent_path: String,
    pub(crate) name: String,
    pub(crate) kind: CreateRemoteEntryKind,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CreateRemoteEntryKind {
    File,
    Directory,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RenameRemotePathRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) path: String,
    pub(crate) new_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteRemotePathRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    // Batch: all paths are deleted over a single dedicated connection.
    pub(crate) paths: Vec<String>,
    pub(crate) operation_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CopyRemotePathRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) source_path: String,
    pub(crate) destination_directory: String,
    pub(crate) operation_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenRemoteFileRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) path: String,
    pub(crate) operation_id: String,
    pub(crate) application_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateRemotePermissionsRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) path: String,
    pub(crate) permissions: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadRemoteFileRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) path: String,
    pub(crate) operation_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadRemoteFileResponse {
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) content: String,
    pub(crate) size: u64,
    pub(crate) is_text: bool,
    pub(crate) content_encoding: String,
    pub(crate) truncated: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct RawFilePreviewResponse {
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) size: u64,
    pub(crate) is_text: bool,
    pub(crate) content_encoding: String,
    pub(crate) truncated: bool,
    pub(crate) payload: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RawFilePreviewMetadata<'a> {
    path: &'a str,
    name: &'a str,
    size: u64,
    is_text: bool,
    content_encoding: &'a str,
    truncated: bool,
}

impl RawFilePreviewResponse {
    /// Encodes `[meta_len: u32 BE][meta_json][raw_payload]` for Tauri binary
    /// IPC responses, avoiding Base64 expansion and JSON string escaping for
    /// large binary previews (images, PDFs, media, archives, Office docs).
    pub(crate) fn into_ipc_frame(self) -> Vec<u8> {
        let meta = RawFilePreviewMetadata {
            path: &self.path,
            name: &self.name,
            size: self.size,
            is_text: self.is_text,
            content_encoding: &self.content_encoding,
            truncated: self.truncated,
        };
        let meta_json = serde_json::to_vec(&meta).expect("serialize preview metadata");
        let meta_len = u32::try_from(meta_json.len()).expect("preview metadata fits u32");
        let mut frame = Vec::with_capacity(4 + meta_json.len() + self.payload.len());
        frame.extend_from_slice(&meta_len.to_be_bytes());
        frame.extend_from_slice(&meta_json);
        frame.extend_from_slice(&self.payload);
        frame
    }

    pub(crate) fn into_json_response(self) -> ReadRemoteFileResponse {
        use base64::Engine;
        let (content, content_encoding) = match self.content_encoding.as_str() {
            "utf8" => (
                String::from_utf8(self.payload).unwrap_or_default(),
                "utf8".to_string(),
            ),
            "none" => (String::new(), "none".to_string()),
            _ => (
                base64::engine::general_purpose::STANDARD.encode(&self.payload),
                "base64".to_string(),
            ),
        };
        ReadRemoteFileResponse {
            path: self.path,
            name: self.name,
            content,
            size: self.size,
            is_text: self.is_text,
            content_encoding,
            truncated: self.truncated,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TextLineEnding {
    Lf,
    Crlf,
}

fn default_line_ending_lf() -> TextLineEnding {
    TextLineEnding::Lf
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FileEditReadOnlyReason {
    TooLarge,
    Binary,
    NonUtf8,
    PermissionDenied,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadEditableFileResponse {
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) content: String,
    pub(crate) size: u64,
    pub(crate) is_text: bool,
    pub(crate) content_encoding: String,
    pub(crate) truncated: bool,
    pub(crate) editable: bool,
    pub(crate) large_file_mode: bool,
    pub(crate) read_only_reason: Option<FileEditReadOnlyReason>,
    pub(crate) line_ending: TextLineEnding,
    pub(crate) has_bom: bool,
    pub(crate) sha256: Option<String>,
    pub(crate) modified_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WriteLocalFileRequest {
    pub(crate) path: String,
    pub(crate) content: String,
    pub(crate) expected_sha256: Option<String>,
    #[serde(default)]
    pub(crate) force: bool,
    #[serde(default = "default_line_ending_lf")]
    pub(crate) line_ending: TextLineEnding,
    #[serde(default)]
    pub(crate) has_bom: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WriteRemoteFileRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) path: String,
    pub(crate) content: String,
    pub(crate) expected_sha256: Option<String>,
    #[serde(default)]
    pub(crate) expected_size: Option<u64>,
    #[serde(default)]
    pub(crate) force: bool,
    #[serde(default = "default_line_ending_lf")]
    pub(crate) line_ending: TextLineEnding,
    #[serde(default)]
    pub(crate) has_bom: bool,
    pub(crate) operation_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WriteFileResponse {
    pub(crate) status: String,
    pub(crate) path: String,
    pub(crate) size: u64,
    pub(crate) sha256: String,
    pub(crate) modified_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalFileStatResponse {
    pub(crate) exists: bool,
    pub(crate) size: Option<u64>,
    pub(crate) modified_ms: Option<u64>,
    pub(crate) sha256: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadRemotePathsRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) remote_paths: Vec<String>,
    pub(crate) destination_directory: String,
    pub(crate) save_destination: Option<crate::file_actions::SaveFileDestination>,
    #[serde(default)]
    pub(crate) conflict_policies: Vec<UploadConflictPolicy>,
    pub(crate) operation_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadLocalPathsRequest {
    #[serde(flatten)]
    pub(crate) connection: RemoteConnectionRequest,
    pub(crate) destination_directory: String,
    pub(crate) local_paths: Vec<String>,
    #[serde(default)]
    pub(crate) conflict_policies: Vec<UploadConflictPolicy>,
    pub(crate) operation_id: String,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TransferItemStatus {
    Completed,
    Failed,
    Skipped,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransferItemResult {
    pub(crate) source_path: String,
    pub(crate) destination_path: Option<String>,
    pub(crate) status: TransferItemStatus,
    pub(crate) error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransferBatchResult {
    pub(crate) items: Vec<TransferItemResult>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CopyLocalPathsRequest {
    pub(crate) source_paths: Vec<String>,
    pub(crate) destination_directory: String,
    #[serde(default)]
    pub(crate) conflict_policies: Vec<UploadConflictPolicy>,
    pub(crate) operation_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CopyRemoteToRemoteRequest {
    pub(crate) source_connection: RemoteConnectionRequest,
    pub(crate) destination_connection: RemoteConnectionRequest,
    pub(crate) source_paths: Vec<String>,
    pub(crate) destination_directory: String,
    #[serde(default)]
    pub(crate) conflict_policies: Vec<UploadConflictPolicy>,
    pub(crate) operation_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostKeyCheckRequest {
    pub(crate) host: String,
    pub(crate) port: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostKeyCheckResult {
    pub(crate) status: HostKeyCheckStatus,
    pub(crate) fingerprint: Option<String>,
    pub(crate) message: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HostKeyCheckStatus {
    Match,
    Mismatch,
    NotFound,
    Failure,
}

#[cfg(test)]
mod host_key_check_status_tests {
    use super::HostKeyCheckStatus;

    #[test]
    fn not_found_serializes_as_frontend_camel_case_status() {
        assert_eq!(
            serde_json::to_string(&HostKeyCheckStatus::NotFound).unwrap(),
            "\"notFound\""
        );
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", content = "payload")]
pub(crate) enum CreateSessionError {
    HostKeyUnknown {
        host: String,
        port: u16,
        fingerprint: Option<String>,
    },
    HostKeyMismatch {
        host: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        fingerprint: Option<String>,
    },
    PasswordRequired {
        host: String,
        port: u16,
        username: String,
    },
    Other {
        message: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "type", content = "payload")]
pub(crate) enum SessionErrorEvent {
    HostKeyUnknown {
        session_id: String,
        host: String,
        port: u16,
        fingerprint: Option<String>,
    },
    HostKeyMismatch {
        session_id: String,
        host: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        fingerprint: Option<String>,
    },
}

/// Structured connection failure that preserves host-key metadata so callers
/// can emit trust dialogs instead of plain error strings.
#[derive(Debug, Clone)]
pub(crate) enum ConnectionError {
    HostKeyUnknown {
        host: String,
        port: u16,
        fingerprint: Option<String>,
    },
    HostKeyMismatch {
        host: String,
        port: u16,
        fingerprint: Option<String>,
    },
    PasswordRequired {
        host: String,
        port: u16,
        username: String,
    },
    Other {
        message: String,
    },
}

impl ConnectionError {
    pub(crate) fn message(&self) -> String {
        match self {
            ConnectionError::HostKeyUnknown { host, port, .. } => {
                format!(
                    "host key for {host}:{port} is not known — trust this host before connecting"
                )
            }
            ConnectionError::HostKeyMismatch { host, port, .. } => {
                format!("host key for {host}:{port} does not match the known key — possible man-in-the-middle attack")
            }
            ConnectionError::PasswordRequired {
                host,
                port,
                username,
            } => {
                format!("password authentication required for {username}@{host}:{port}")
            }
            ConnectionError::Other { message } => message.clone(),
        }
    }

    /// Lossless conversion into the command-facing error so `create_session`
    /// rejects with the same host-key classification the connection produced.
    pub(crate) fn to_create_session_error(&self) -> CreateSessionError {
        match self {
            ConnectionError::HostKeyUnknown {
                host,
                port,
                fingerprint,
            } => CreateSessionError::HostKeyUnknown {
                host: host.clone(),
                port: *port,
                fingerprint: fingerprint.clone(),
            },
            ConnectionError::HostKeyMismatch {
                host,
                port,
                fingerprint,
            } => CreateSessionError::HostKeyMismatch {
                host: host.clone(),
                port: *port,
                fingerprint: fingerprint.clone(),
            },
            ConnectionError::PasswordRequired {
                host,
                port,
                username,
            } => CreateSessionError::PasswordRequired {
                host: host.clone(),
                port: *port,
                username: username.clone(),
            },
            ConnectionError::Other { message } => CreateSessionError::Other {
                message: message.clone(),
            },
        }
    }
}

/// Structured remote filesystem error. Serialization matches `CreateSessionError`
/// so the frontend can reuse the same host-key dialog handling.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", content = "payload")]
pub(crate) enum RemoteFsError {
    HostKeyUnknown {
        host: String,
        port: u16,
        fingerprint: Option<String>,
    },
    HostKeyMismatch {
        host: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        fingerprint: Option<String>,
    },
    PasswordRequired {
        host: String,
        port: u16,
        username: String,
    },
    Other {
        message: String,
    },
}

impl RemoteFsError {
    pub(crate) fn from_connection_error(error: ConnectionError) -> Self {
        match error {
            ConnectionError::HostKeyUnknown {
                host,
                port,
                fingerprint,
            } => RemoteFsError::HostKeyUnknown {
                host,
                port,
                fingerprint,
            },
            ConnectionError::HostKeyMismatch {
                host,
                port,
                fingerprint,
            } => RemoteFsError::HostKeyMismatch {
                host,
                port,
                fingerprint,
            },
            ConnectionError::PasswordRequired {
                host,
                port,
                username,
            } => RemoteFsError::PasswordRequired {
                host,
                port,
                username,
            },
            ConnectionError::Other { message } => RemoteFsError::Other { message },
        }
    }
}

#[cfg(test)]
mod create_session_error_tests {
    use super::CreateSessionError;

    #[test]
    fn host_key_unknown_serializes_with_pascal_case_type_tag() {
        let error = CreateSessionError::HostKeyUnknown {
            host: "example.com".to_string(),
            port: 22,
            fingerprint: Some("SHA256:abc".to_string()),
        };
        assert_eq!(
            serde_json::to_string(&error).unwrap(),
            r#"{"type":"HostKeyUnknown","payload":{"host":"example.com","port":22,"fingerprint":"SHA256:abc"}}"#
        );
    }

    #[test]
    fn host_key_mismatch_serializes_with_pascal_case_type_tag() {
        let error = CreateSessionError::HostKeyMismatch {
            host: "example.com".to_string(),
            port: 22,
            fingerprint: None,
        };
        assert_eq!(
            serde_json::to_string(&error).unwrap(),
            r#"{"type":"HostKeyMismatch","payload":{"host":"example.com","port":22}}"#
        );
    }

    #[test]
    fn host_key_mismatch_preserves_the_presented_fingerprint() {
        let error = CreateSessionError::HostKeyMismatch {
            host: "example.com".to_string(),
            port: 22,
            fingerprint: Some("ED25519 SHA256:changed".to_string()),
        };
        assert_eq!(
            serde_json::to_string(&error).unwrap(),
            r#"{"type":"HostKeyMismatch","payload":{"host":"example.com","port":22,"fingerprint":"ED25519 SHA256:changed"}}"#
        );
    }

    #[test]
    fn password_required_serializes_with_pascal_case_type_tag() {
        let error = CreateSessionError::PasswordRequired {
            host: "example.com".to_string(),
            port: 22,
            username: "root".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&error).unwrap(),
            r#"{"type":"PasswordRequired","payload":{"host":"example.com","port":22,"username":"root"}}"#
        );
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrustHostRequest {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) expected_fingerprint: String,
    pub(crate) jump_host: Option<JumpHostConfig>,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AuthMethod {
    Auto,
    Password,
    Key,
    Agent,
    KeyboardInteractive,
}

impl AuthMethod {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AuthMethod::Auto => "auto",
            AuthMethod::Password => "password",
            AuthMethod::Key => "key",
            AuthMethod::Agent => "agent",
            AuthMethod::KeyboardInteractive => "keyboardInteractive",
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProfileAuthMethod {
    Auto,
    Password,
    Key,
    Agent,
    KeyboardInteractive,
}

impl ProfileAuthMethod {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            ProfileAuthMethod::Auto => "auto",
            ProfileAuthMethod::Password => "password",
            ProfileAuthMethod::Key => "key",
            ProfileAuthMethod::Agent => "agent",
            ProfileAuthMethod::KeyboardInteractive => "keyboardInteractive",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SshTransportMode {
    #[default]
    Builtin,
    SystemOpenSsh,
}

impl SshTransportMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            SshTransportMode::Builtin => "builtin",
            SshTransportMode::SystemOpenSsh => "systemOpenSsh",
        }
    }

    pub(crate) fn from_db_str(value: &str) -> Option<Self> {
        match value {
            "builtin" => Some(Self::Builtin),
            "systemOpenSsh" => Some(Self::SystemOpenSsh),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemOpenSshStatus {
    pub(crate) available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) binary_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) version: Option<String>,
    pub(crate) supports_control_master: bool,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RemoteHelperMode {
    #[default]
    Off,
    Enabled,
}

impl RemoteHelperMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            RemoteHelperMode::Off => "off",
            RemoteHelperMode::Enabled => "enabled",
        }
    }

    pub(crate) fn from_db_str(value: &str) -> Option<Self> {
        match value {
            "off" => Some(Self::Off),
            "enabled" => Some(Self::Enabled),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RemoteHelperState {
    Disabled,
    NotInstalled,
    Deploying,
    Ready,
    Unsupported,
    Error,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteHelperStatus {
    pub(crate) state: RemoteHelperState,
    pub(crate) protocol_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) arch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) remote_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) sha256: Option<String>,
    #[serde(default)]
    pub(crate) capabilities: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) message: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteHelperListenPort {
    pub(crate) port: u16,
    pub(crate) bind_addr: String,
    pub(crate) protocol: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) process_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteHelperPortsEvent {
    pub(crate) connection_key: String,
    pub(crate) host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) openssh_alias: Option<String>,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) ports: Vec<RemoteHelperListenPort>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenSshConfigJumpHost {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) auth_method: AuthMethod,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenSshConfigHost {
    pub(crate) alias: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) identity_files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) jump_host: Option<OpenSshConfigJumpHost>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) recommended_transport: Option<SshTransportMode>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) compatibility_reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenSshConfigSnapshot {
    pub(crate) found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) default_username: Option<String>,
    pub(crate) hosts: Vec<OpenSshConfigHost>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum UploadConflictPolicy {
    Overwrite,
    Replace,
    Skip,
    Fail,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatusEvent {
    pub(crate) session_id: String,
    pub(crate) status: SessionStatus,
    pub(crate) message: Option<String>,
}

/// Host identity attached to a closed event so the frontend can render the
/// disconnecting session even after its store record is gone.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionIdentity {
    pub(crate) title: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClosedEvent {
    pub(crate) session_id: String,
    pub(crate) identity: Option<SessionIdentity>,
    pub(crate) reason: Option<String>,
    pub(crate) reason_kind: ClosedReasonKind,
    pub(crate) retryable: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ClosedReasonKind {
    LocalClose,
    ControllerDropped,
    RemoteExit,
    TransportDisconnect,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TransferProgressPhase {
    #[default]
    Transferring,
    Finalizing,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadProgressEvent {
    pub(crate) operation_id: String,
    pub(crate) current_path: Option<String>,
    pub(crate) total_bytes: u64,
    pub(crate) uploaded_bytes: u64,
    pub(crate) total_steps: u64,
    pub(crate) completed_steps: u64,
    pub(crate) phase: TransferProgressPhase,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteProgressEvent {
    pub(crate) operation_id: String,
    pub(crate) current_path: Option<String>,
    pub(crate) total_steps: u64,
    pub(crate) completed_steps: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadProgressEvent {
    pub(crate) operation_id: String,
    pub(crate) current_path: Option<String>,
    pub(crate) total_bytes: u64,
    pub(crate) downloaded_bytes: u64,
    pub(crate) total_steps: u64,
    pub(crate) completed_steps: u64,
    pub(crate) phase: TransferProgressPhase,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteCopyProgressEvent {
    pub(crate) operation_id: String,
    pub(crate) current_path: Option<String>,
    pub(crate) total_bytes: u64,
    pub(crate) copied_bytes: u64,
    pub(crate) total_steps: u64,
    pub(crate) completed_steps: u64,
    pub(crate) phase: TransferProgressPhase,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteDirectoryListing {
    pub(crate) path: String,
    pub(crate) parent_path: Option<String>,
    pub(crate) entries: Vec<RemoteFileEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteFileEntry {
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) kind: RemoteFileKind,
    pub(crate) size: Option<u64>,
    pub(crate) modified_at: Option<u64>,
    pub(crate) permissions: Option<u32>,
    pub(crate) owner_uid: Option<u32>,
    pub(crate) group_gid: Option<u32>,
    pub(crate) owner_name: Option<String>,
    pub(crate) group_name: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SessionStatus {
    Connecting,
    Connected,
    Disconnected,
    Error,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SessionTerminalKind {
    Local,
    Remote,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RemoteFileKind {
    Directory,
    File,
    Symlink,
    Other,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum KeyCredentialKind {
    Password,
    KeyFile,
}

impl std::fmt::Display for KeyCredentialKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            KeyCredentialKind::Password => write!(f, "password"),
            KeyCredentialKind::KeyFile => write!(f, "keyFile"),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeyCredentialSummary {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) key_type: String,
    pub(crate) kind: KeyCredentialKind,
    pub(crate) service: String,
    pub(crate) public_key: Option<String>,
    pub(crate) fingerprint: Option<String>,
    pub(crate) updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnownHostEntry {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) fingerprint: String,
    pub(crate) key_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) trusted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LogFileInfo {
    pub(crate) name: String,
    pub(crate) size: u64,
    pub(crate) modified_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalDirectoryListing {
    pub(crate) path: String,
    pub(crate) parent_path: Option<String>,
    pub(crate) entries: Vec<LocalFileEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalFileEntry {
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) kind: RemoteFileKind,
    pub(crate) size: Option<u64>,
    pub(crate) modified_at: Option<u64>,
}
pub(crate) enum SessionCommand {
    Write(String),
    WriteBytes(Vec<u8>),
    NativeControl(NativeControlFrame),
    Resize {
        cols: u32,
        rows: u32,
    },
    /// FIFO barrier after the initial resize, not a Shell input or NIP proof.
    #[cfg(any(windows, test))]
    StartupReady,
    Close,
}

pub(crate) struct NativeControlFrame {
    pub bytes: Vec<u8>,
    pub wake_editor: bool,
    inflight: Arc<std::sync::atomic::AtomicUsize>,
}
impl Drop for NativeControlFrame {
    fn drop(&mut self) {
        self.inflight.fetch_sub(1, AtomicOrdering::AcqRel);
    }
}

pub(crate) enum SessionCommandSender {
    Standard(StandardSender<SessionCommand>),
    Event(EventSender<SessionCommand>),
}

impl SessionCommandSender {
    fn send(&self, command: SessionCommand) -> Result<(), ()> {
        match self {
            Self::Standard(sender) => sender.send(command).map_err(|_| ()),
            Self::Event(sender) => sender.send(command).map_err(|_| ()),
        }
    }
}

pub(crate) struct ManagedSession {
    pub(crate) sender: SessionCommandSender,
    /// Poked after each enqueued command so an event-driven session worker
    /// wakes from its idle socket wait immediately. Local sessions select on
    /// their command channel directly and leave this empty.
    pub(crate) waker: Option<crate::session::SessionWaker>,
    /// Local workers block in a channel select rather than on the SSH socket.
    /// A capacity-one notification coalesces ready/pause/resume changes while
    /// still waking an idle local worker immediately.
    pub(crate) output_state_sender: Option<EventSender<()>>,
    pub(crate) status: StatusEvent,
    /// Signals that the frontend has attached its event listeners, so the
    /// session worker may emit output live instead of buffering it.
    pub(crate) output_ready: Arc<AtomicBool>,
    /// Set by the frontend when xterm's parser backlog crosses its high
    /// watermark. Remote workers stop reading; local workers stop draining
    /// their bounded reader queue until the backlog drains.
    pub(crate) output_paused: Arc<AtomicBool>,
    pub(crate) terminal_kind: SessionTerminalKind,
    pub(crate) identity: SessionIdentity,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SessionTargetState {
    pub(crate) terminal_kind: SessionTerminalKind,
    pub(crate) identity: SessionIdentity,
    pub(crate) status: SessionStatus,
}

#[derive(Default)]
struct SessionRegistry {
    sessions: HashMap<String, ManagedSession>,
    ssh_jump_hosts: HashMap<String, (String, u16, String)>,
    vim_bridges: HashMap<String, crate::terminal_vim_bridge::BridgeClient>,
    native_inflight: HashMap<String, Arc<std::sync::atomic::AtomicUsize>>,
    worker_shutdowns: HashMap<String, EventReceiver<()>>,
}

#[derive(Clone, Default)]
pub(crate) struct SessionManager {
    registry: Arc<Mutex<SessionRegistry>>,
}

pub(crate) struct ConnectedSftp {
    pub(crate) session: Session,
    pub(crate) sftp: Sftp,
    pub(crate) _jump_session: Option<Session>,
}

const CANCELLATION_TOMBSTONE_LIMIT: usize = 512;

#[derive(Clone, Copy, PartialEq, Eq)]
enum CancellationTombstoneKind {
    PendingCancel,
    Completed,
}

struct CancellationTombstone {
    kind: CancellationTombstoneKind,
    generation: u64,
}

#[derive(Default)]
struct CancellationRegistryState {
    operations: HashMap<String, Arc<AtomicBool>>,
    tombstones: HashMap<String, CancellationTombstone>,
    tombstone_order: VecDeque<(String, u64)>,
    next_generation: u64,
}

pub(crate) struct CancellationRegistry {
    kind: &'static str,
    state: Mutex<CancellationRegistryState>,
}

impl CancellationRegistry {
    pub(crate) fn new(kind: &'static str) -> Self {
        Self {
            kind,
            state: Mutex::new(CancellationRegistryState::default()),
        }
    }

    fn remember_tombstone(
        state: &mut CancellationRegistryState,
        operation_id: String,
        kind: CancellationTombstoneKind,
    ) {
        state.next_generation = state.next_generation.wrapping_add(1).max(1);
        let generation = state.next_generation;
        state.tombstones.insert(
            operation_id.clone(),
            CancellationTombstone { kind, generation },
        );
        state.tombstone_order.push_back((operation_id, generation));

        while state.tombstone_order.len() > CANCELLATION_TOMBSTONE_LIMIT {
            let Some((old_operation_id, old_generation)) = state.tombstone_order.pop_front() else {
                break;
            };
            if state
                .tombstones
                .get(&old_operation_id)
                .is_some_and(|entry| entry.generation == old_generation)
            {
                state.tombstones.remove(&old_operation_id);
            }
        }
    }

    pub(crate) fn register(&self, operation_id: String) -> Result<Arc<AtomicBool>, String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| format!("{} cancellation registry poisoned", self.kind))?;
        let cancelled_before_registration = state
            .tombstones
            .remove(&operation_id)
            .is_some_and(|entry| entry.kind == CancellationTombstoneKind::PendingCancel);
        let flag = Arc::new(AtomicBool::new(cancelled_before_registration));
        if let Some(previous) = state.operations.insert(operation_id.clone(), flag.clone()) {
            warn!(
                "{} cancellation registry: duplicate operation_id {operation_id}, cancelling previous registration",
                self.kind
            );
            previous.store(true, AtomicOrdering::SeqCst);
        }
        Ok(flag)
    }

    pub(crate) fn cancel(&self, operation_id: &str) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| format!("{} cancellation registry poisoned", self.kind))?;
        if let Some(flag) = state.operations.get(operation_id) {
            flag.store(true, AtomicOrdering::SeqCst);
            return Ok(());
        }
        if state.tombstones.contains_key(operation_id) {
            return Ok(());
        }
        Self::remember_tombstone(
            &mut state,
            operation_id.to_string(),
            CancellationTombstoneKind::PendingCancel,
        );
        Ok(())
    }

    pub(crate) fn remove(&self, operation_id: &str) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| format!("{} cancellation registry poisoned", self.kind))?;
        if state.operations.remove(operation_id).is_some() {
            Self::remember_tombstone(
                &mut state,
                operation_id.to_string(),
                CancellationTombstoneKind::Completed,
            );
        }
        Ok(())
    }

    pub(crate) fn remove_if_current(
        &self,
        operation_id: &str,
        registered_flag: &Arc<AtomicBool>,
    ) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| format!("{} cancellation registry poisoned", self.kind))?;
        let is_current = state
            .operations
            .get(operation_id)
            .is_some_and(|active_flag| Arc::ptr_eq(active_flag, registered_flag));
        if !is_current {
            return Ok(());
        }
        state.operations.remove(operation_id);
        Self::remember_tombstone(
            &mut state,
            operation_id.to_string(),
            CancellationTombstoneKind::Completed,
        );
        Ok(())
    }
}

macro_rules! cancellation_registry {
    ($name:ident, $kind:literal) => {
        pub(crate) struct $name(CancellationRegistry);

        impl $name {
            pub(crate) fn register(&self, operation_id: String) -> Result<Arc<AtomicBool>, String> {
                self.0.register(operation_id)
            }

            pub(crate) fn cancel(&self, operation_id: &str) -> Result<(), String> {
                self.0.cancel(operation_id)
            }

            #[allow(dead_code)]
            pub(crate) fn remove(&self, operation_id: &str) -> Result<(), String> {
                self.0.remove(operation_id)
            }

            #[allow(dead_code)]
            pub(crate) fn remove_if_current(
                &self,
                operation_id: &str,
                registered_flag: &Arc<AtomicBool>,
            ) -> Result<(), String> {
                self.0.remove_if_current(operation_id, registered_flag)
            }
        }

        impl Default for $name {
            fn default() -> Self {
                Self(CancellationRegistry::new($kind))
            }
        }
    };
}

cancellation_registry!(UploadCancellationRegistry, "upload");
cancellation_registry!(DeleteCancellationRegistry, "delete");
cancellation_registry!(PreflightCancellationRegistry, "connection preflight");
cancellation_registry!(RemoteHealthCancellationRegistry, "remote health snapshot");

pub(crate) trait TransferEventEmitter: Clone {
    fn emit_transfer_event<S>(&self, event: &str, payload: S) -> Result<(), String>
    where
        S: Serialize + Clone;
}

impl<R: Runtime> TransferEventEmitter for AppHandle<R> {
    fn emit_transfer_event<S>(&self, event: &str, payload: S) -> Result<(), String>
    where
        S: Serialize + Clone,
    {
        self.emit(event, payload).map_err(|error| error.to_string())
    }
}

pub(crate) const REMOTE_FILE_READ_CANCELLED_MESSAGE: &str = "remote file read cancelled";
const REMOTE_FILE_READ_CANCELLATION_TOMBSTONE_LIMIT: usize = 1_024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum RemoteFileReadCancellationTombstoneKind {
    PendingCancel,
    Completed,
}

#[derive(Clone, Copy)]
struct RemoteFileReadCancellationTombstone {
    kind: RemoteFileReadCancellationTombstoneKind,
    generation: u64,
}

#[derive(Default)]
struct RemoteFileReadCancellationState {
    active: HashMap<String, Arc<AtomicBool>>,
    tombstones: HashMap<String, RemoteFileReadCancellationTombstone>,
    tombstone_order: VecDeque<(String, u64)>,
    next_generation: u64,
}

/// Cancellation state for one-shot remote open/preview reads.
///
/// Unlike the transfer registries, cancellation can race ahead of command
/// registration when a preview is closed immediately after it starts. A
/// bounded pending tombstone carries that cancellation into `register`.
/// Completed tombstones make late/repeated cancellation idempotent without
/// turning it into a pending cancellation for an already-finished read.
#[derive(Default)]
pub(crate) struct RemoteFileReadCancellationRegistry {
    state: Mutex<RemoteFileReadCancellationState>,
}

impl RemoteFileReadCancellationRegistry {
    fn remember_tombstone(
        state: &mut RemoteFileReadCancellationState,
        operation_id: String,
        kind: RemoteFileReadCancellationTombstoneKind,
    ) {
        state.next_generation = state.next_generation.wrapping_add(1).max(1);
        let generation = state.next_generation;
        state.tombstones.insert(
            operation_id.clone(),
            RemoteFileReadCancellationTombstone { kind, generation },
        );
        state.tombstone_order.push_back((operation_id, generation));

        while state.tombstone_order.len() > REMOTE_FILE_READ_CANCELLATION_TOMBSTONE_LIMIT {
            let Some((old_operation_id, old_generation)) = state.tombstone_order.pop_front() else {
                break;
            };
            if state
                .tombstones
                .get(&old_operation_id)
                .is_some_and(|entry| entry.generation == old_generation)
            {
                state.tombstones.remove(&old_operation_id);
            }
        }
    }

    pub(crate) fn register(&self, operation_id: String) -> Result<Arc<AtomicBool>, String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "remote file read cancellation registry poisoned".to_string())?;
        let cancelled_before_registration =
            state.tombstones.remove(&operation_id).is_some_and(|entry| {
                entry.kind == RemoteFileReadCancellationTombstoneKind::PendingCancel
            });
        let flag = Arc::new(AtomicBool::new(cancelled_before_registration));
        if let Some(previous) = state.active.insert(operation_id.clone(), flag.clone()) {
            warn!(
                "remote file read cancellation registry: duplicate operation_id {operation_id}, cancelling previous registration"
            );
            previous.store(true, AtomicOrdering::SeqCst);
        }
        Ok(flag)
    }

    pub(crate) fn cancel(&self, operation_id: &str) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "remote file read cancellation registry poisoned".to_string())?;
        if let Some(flag) = state.active.get(operation_id) {
            flag.store(true, AtomicOrdering::SeqCst);
            return Ok(());
        }
        if state.tombstones.contains_key(operation_id) {
            return Ok(());
        }
        Self::remember_tombstone(
            &mut state,
            operation_id.to_string(),
            RemoteFileReadCancellationTombstoneKind::PendingCancel,
        );
        Ok(())
    }

    pub(crate) fn remove(
        &self,
        operation_id: &str,
        registered_flag: &Arc<AtomicBool>,
    ) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "remote file read cancellation registry poisoned".to_string())?;
        let is_current_registration = state
            .active
            .get(operation_id)
            .is_some_and(|active_flag| Arc::ptr_eq(active_flag, registered_flag));
        if !is_current_registration {
            return Ok(());
        }
        state.active.remove(operation_id);
        if !state
            .tombstones
            .get(operation_id)
            .is_some_and(|entry| entry.kind == RemoteFileReadCancellationTombstoneKind::Completed)
        {
            Self::remember_tombstone(
                &mut state,
                operation_id.to_string(),
                RemoteFileReadCancellationTombstoneKind::Completed,
            );
        }
        Ok(())
    }
}

#[derive(Default, Clone, Copy)]
pub(crate) struct DownloadScanStats {
    pub(crate) total_bytes: u64,
    pub(crate) total_steps: u64,
    pub(crate) total_files: u64,
}

impl DownloadScanStats {
    pub(crate) fn combine(&mut self, other: DownloadScanStats) {
        self.total_bytes = self.total_bytes.saturating_add(other.total_bytes);
        self.total_steps = self.total_steps.saturating_add(other.total_steps);
        self.total_files = self.total_files.saturating_add(other.total_files);
    }
}

pub(crate) struct DownloadProgressTracker<E: TransferEventEmitter> {
    emitter: E,
    operation_id: String,
    cancel_flag: Arc<AtomicBool>,
    current_path: Option<String>,
    total_bytes: u64,
    downloaded_bytes: u64,
    total_steps: u64,
    completed_steps: u64,
    phase: TransferProgressPhase,
    emit_state: ProgressEmitState,
}

/// Minimum interval between coalesced progress snapshots. The trackers retain
/// their latest counters/path while the interval is closed, then emit that
/// latest state on the next eligible update or a forced final/cancel flush.
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);

fn should_emit_progress(last_emitted_at: Option<Instant>, now: Instant, force: bool) -> bool {
    force
        || last_emitted_at
            .is_none_or(|instant| now.saturating_duration_since(instant) >= PROGRESS_EMIT_INTERVAL)
}

fn crossed_progress_total(previous: u64, current: u64, total: u64) -> bool {
    total > 0 && previous < total && current >= total
}

#[derive(Default)]
struct ProgressEmitState {
    last_emitted_at: Cell<Option<Instant>>,
    dirty: Cell<bool>,
}

impl ProgressEmitState {
    fn mark_dirty(&self) {
        self.dirty.set(true);
    }

    fn should_emit(&self, force: bool) -> bool {
        self.should_emit_at(Instant::now(), force)
    }

    fn should_emit_at(&self, now: Instant, force: bool) -> bool {
        self.dirty.get() && should_emit_progress(self.last_emitted_at.get(), now, force)
    }

    fn mark_emitted(&self) {
        self.mark_emitted_at(Instant::now());
    }

    fn mark_emitted_at(&self, now: Instant) {
        self.last_emitted_at.set(Some(now));
        self.dirty.set(false);
    }

    fn needs_flush(&self) -> bool {
        self.dirty.get()
    }
}

impl<E: TransferEventEmitter> DownloadProgressTracker<E> {
    pub(crate) fn new(
        emitter: E,
        operation_id: String,
        cancel_flag: Arc<AtomicBool>,
        stats: DownloadScanStats,
    ) -> Self {
        Self {
            emitter,
            operation_id,
            cancel_flag,
            current_path: None,
            total_bytes: stats.total_bytes,
            downloaded_bytes: 0,
            total_steps: stats.total_steps,
            completed_steps: 0,
            phase: TransferProgressPhase::Transferring,
            emit_state: ProgressEmitState::default(),
        }
    }

    pub(crate) fn set_phase(&mut self, phase: TransferProgressPhase) -> Result<(), String> {
        if self.phase == phase {
            return Ok(());
        }
        self.phase = phase;
        self.emit_state.mark_dirty();
        self.emit_if_due(true)
    }

    pub(crate) fn set_current_path(&mut self, path: Option<String>) -> Result<(), String> {
        let flush = path.is_none();
        self.current_path = path;
        self.emit_state.mark_dirty();
        self.emit_if_due(flush)
    }

    pub(crate) fn add_total_bytes(&mut self, count: u64) {
        if count == 0 {
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(count);
        self.emit_state.mark_dirty();
    }

    pub(crate) fn advance_bytes(&mut self, count: u64) -> Result<(), String> {
        let previous = self.downloaded_bytes;
        self.downloaded_bytes = self.downloaded_bytes.saturating_add(count);
        self.emit_state.mark_dirty();
        // Throttled: byte progress emits at most once per
        // PROGRESS_EMIT_INTERVAL, except when the transfer just completed.
        let completed = crossed_progress_total(previous, self.downloaded_bytes, self.total_bytes);
        self.emit_if_due(completed)
    }

    pub(crate) fn finish_step(&mut self) -> Result<(), String> {
        let previous = self.completed_steps;
        self.completed_steps = self.completed_steps.saturating_add(1).min(self.total_steps);
        self.emit_state.mark_dirty();
        let completed = crossed_progress_total(previous, self.completed_steps, self.total_steps);
        self.emit_if_due(completed)
    }

    pub(crate) fn ensure_not_cancelled(&self) -> Result<(), String> {
        if self.cancel_flag.load(AtomicOrdering::SeqCst) {
            if let Err(error) = self.emit() {
                warn!("failed to flush download progress on cancellation: {error}");
            }
            return Err("download cancelled".to_string());
        }
        Ok(())
    }

    fn emit_if_due(&self, force: bool) -> Result<(), String> {
        if self.emit_state.should_emit(force) {
            self.emit()?;
        }
        Ok(())
    }

    pub(crate) fn emit(&self) -> Result<(), String> {
        self.emit_state.mark_emitted();
        // A failed progress emit must not abort the transfer; log and continue.
        if let Err(error) = self.emitter.emit_transfer_event(
            super::DOWNLOAD_PROGRESS_EVENT,
            DownloadProgressEvent {
                operation_id: self.operation_id.clone(),
                current_path: self.current_path.clone(),
                total_bytes: self.total_bytes,
                downloaded_bytes: self.downloaded_bytes,
                total_steps: self.total_steps,
                completed_steps: self.completed_steps,
                phase: self.phase,
            },
        ) {
            warn!("failed to emit download progress event: {error}");
        }
        Ok(())
    }
}

impl<E: TransferEventEmitter> Drop for DownloadProgressTracker<E> {
    fn drop(&mut self) {
        if self.emit_state.needs_flush() {
            let _ = self.emit();
        }
    }
}

cancellation_registry!(DownloadCancellationRegistry, "download");
cancellation_registry!(RemoteCopyCancellationRegistry, "remote copy");

#[derive(Default, Clone, Copy)]
pub(crate) struct RemoteCopyScanStats {
    pub(crate) total_bytes: u64,
    pub(crate) total_steps: u64,
    pub(crate) total_files: u64,
}

impl RemoteCopyScanStats {
    pub(crate) fn combine(&mut self, other: RemoteCopyScanStats) {
        self.total_bytes = self.total_bytes.saturating_add(other.total_bytes);
        self.total_steps = self.total_steps.saturating_add(other.total_steps);
        self.total_files = self.total_files.saturating_add(other.total_files);
    }
}

pub(crate) struct RemoteCopyProgressTracker<E: TransferEventEmitter> {
    emitter: E,
    operation_id: String,
    cancel_flag: Arc<AtomicBool>,
    current_path: Option<String>,
    total_bytes: u64,
    copied_bytes: u64,
    total_steps: u64,
    completed_steps: u64,
    phase: TransferProgressPhase,
    emit_state: ProgressEmitState,
}

impl<E: TransferEventEmitter> RemoteCopyProgressTracker<E> {
    pub(crate) fn new(
        emitter: E,
        operation_id: String,
        cancel_flag: Arc<AtomicBool>,
        stats: RemoteCopyScanStats,
    ) -> Self {
        Self {
            emitter,
            operation_id,
            cancel_flag,
            current_path: None,
            total_bytes: stats.total_bytes,
            copied_bytes: 0,
            total_steps: stats.total_steps,
            completed_steps: 0,
            phase: TransferProgressPhase::Transferring,
            emit_state: ProgressEmitState::default(),
        }
    }

    pub(crate) fn set_phase(&mut self, phase: TransferProgressPhase) -> Result<(), String> {
        if self.phase == phase {
            return Ok(());
        }
        self.phase = phase;
        self.emit_state.mark_dirty();
        self.emit_if_due(true)
    }

    pub(crate) fn set_current_path(&mut self, path: Option<String>) -> Result<(), String> {
        let flush = path.is_none();
        self.current_path = path;
        self.emit_state.mark_dirty();
        self.emit_if_due(flush)
    }

    pub(crate) fn advance_bytes(&mut self, count: u64) -> Result<(), String> {
        let previous = self.copied_bytes;
        self.copied_bytes = self.copied_bytes.saturating_add(count);
        self.emit_state.mark_dirty();
        // Throttled: byte progress emits at most once per
        // PROGRESS_EMIT_INTERVAL, except when the transfer just completed.
        let completed = crossed_progress_total(previous, self.copied_bytes, self.total_bytes);
        self.emit_if_due(completed)
    }

    pub(crate) fn finish_step(&mut self) -> Result<(), String> {
        let previous = self.completed_steps;
        self.completed_steps = self.completed_steps.saturating_add(1).min(self.total_steps);
        self.emit_state.mark_dirty();
        let completed = crossed_progress_total(previous, self.completed_steps, self.total_steps);
        self.emit_if_due(completed)
    }

    pub(crate) fn ensure_not_cancelled(&self) -> Result<(), String> {
        if self.cancel_flag.load(AtomicOrdering::SeqCst) {
            if let Err(error) = self.emit() {
                warn!("failed to flush remote copy progress on cancellation: {error}");
            }
            return Err("remote copy cancelled".to_string());
        }
        Ok(())
    }

    fn emit_if_due(&self, force: bool) -> Result<(), String> {
        if self.emit_state.should_emit(force) {
            self.emit()?;
        }
        Ok(())
    }

    pub(crate) fn emit(&self) -> Result<(), String> {
        self.emit_state.mark_emitted();
        // A failed progress emit must not abort the transfer; log and continue.
        if let Err(error) = self.emitter.emit_transfer_event(
            super::REMOTE_COPY_PROGRESS_EVENT,
            RemoteCopyProgressEvent {
                operation_id: self.operation_id.clone(),
                current_path: self.current_path.clone(),
                total_bytes: self.total_bytes,
                copied_bytes: self.copied_bytes,
                total_steps: self.total_steps,
                completed_steps: self.completed_steps,
                phase: self.phase,
            },
        ) {
            warn!("failed to emit remote copy progress event: {error}");
        }
        Ok(())
    }
}

impl<E: TransferEventEmitter> Drop for RemoteCopyProgressTracker<E> {
    fn drop(&mut self) {
        if self.emit_state.needs_flush() {
            let _ = self.emit();
        }
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct UploadScanStats {
    pub(crate) total_bytes: u64,
    pub(crate) total_steps: u64,
    pub(crate) total_files: u64,
}

impl UploadScanStats {
    pub(crate) fn combine(&mut self, other: UploadScanStats) {
        self.total_bytes = self.total_bytes.saturating_add(other.total_bytes);
        self.total_steps = self.total_steps.saturating_add(other.total_steps);
        self.total_files = self.total_files.saturating_add(other.total_files);
    }
}

pub(crate) struct UploadProgressTracker<E: TransferEventEmitter> {
    emitter: E,
    operation_id: String,
    cancel_flag: Arc<AtomicBool>,
    current_path: Option<String>,
    total_bytes: u64,
    uploaded_bytes: u64,
    total_steps: u64,
    completed_steps: u64,
    phase: TransferProgressPhase,
    emit_state: ProgressEmitState,
}

pub(crate) struct DeleteProgressTracker {
    app: AppHandle,
    operation_id: String,
    cancel_flag: Arc<AtomicBool>,
    current_path: Option<String>,
    total_steps: u64,
    completed_steps: u64,
    emit_state: ProgressEmitState,
}

impl<E: TransferEventEmitter> UploadProgressTracker<E> {
    pub(crate) fn new(
        emitter: E,
        operation_id: String,
        cancel_flag: Arc<AtomicBool>,
        stats: UploadScanStats,
    ) -> Self {
        Self {
            emitter,
            operation_id,
            cancel_flag,
            current_path: None,
            total_bytes: stats.total_bytes,
            uploaded_bytes: 0,
            total_steps: stats.total_steps,
            completed_steps: 0,
            phase: TransferProgressPhase::Transferring,
            emit_state: ProgressEmitState::default(),
        }
    }

    pub(crate) fn set_phase(&mut self, phase: TransferProgressPhase) -> Result<(), String> {
        if self.phase == phase {
            return Ok(());
        }
        self.phase = phase;
        self.emit_state.mark_dirty();
        self.emit_if_due(true)
    }

    pub(crate) fn set_current_path(&mut self, path: Option<String>) -> Result<(), String> {
        let flush = path.is_none();
        self.current_path = path;
        self.emit_state.mark_dirty();
        self.emit_if_due(flush)
    }

    pub(crate) fn advance_bytes(&mut self, count: u64) -> Result<(), String> {
        let previous = self.uploaded_bytes;
        self.uploaded_bytes = self.uploaded_bytes.saturating_add(count);
        self.emit_state.mark_dirty();
        // Throttled: byte progress emits at most once per
        // PROGRESS_EMIT_INTERVAL, except when the transfer just completed.
        let completed = crossed_progress_total(previous, self.uploaded_bytes, self.total_bytes);
        self.emit_if_due(completed)
    }

    pub(crate) fn finish_step(&mut self) -> Result<(), String> {
        let previous = self.completed_steps;
        self.completed_steps = self.completed_steps.saturating_add(1).min(self.total_steps);
        self.emit_state.mark_dirty();
        let completed = crossed_progress_total(previous, self.completed_steps, self.total_steps);
        self.emit_if_due(completed)
    }

    pub(crate) fn ensure_not_cancelled(&self) -> Result<(), String> {
        if self.cancel_flag.load(AtomicOrdering::SeqCst) {
            if let Err(error) = self.emit() {
                warn!("failed to flush upload progress on cancellation: {error}");
            }
            return Err("upload cancelled".to_string());
        }
        Ok(())
    }

    fn emit_if_due(&self, force: bool) -> Result<(), String> {
        if self.emit_state.should_emit(force) {
            self.emit()?;
        }
        Ok(())
    }

    pub(crate) fn emit(&self) -> Result<(), String> {
        self.emit_state.mark_emitted();
        // A failed progress emit must not abort the transfer; log and continue.
        if let Err(error) = self.emitter.emit_transfer_event(
            super::UPLOAD_PROGRESS_EVENT,
            UploadProgressEvent {
                operation_id: self.operation_id.clone(),
                current_path: self.current_path.clone(),
                total_bytes: self.total_bytes,
                uploaded_bytes: self.uploaded_bytes,
                total_steps: self.total_steps,
                completed_steps: self.completed_steps,
                phase: self.phase,
            },
        ) {
            warn!("failed to emit upload progress event: {error}");
        }
        Ok(())
    }
}

impl<E: TransferEventEmitter> Drop for UploadProgressTracker<E> {
    fn drop(&mut self) {
        if self.emit_state.needs_flush() {
            let _ = self.emit();
        }
    }
}

impl DeleteProgressTracker {
    pub(crate) fn new(
        app: AppHandle,
        operation_id: String,
        cancel_flag: Arc<AtomicBool>,
        total_steps: u64,
    ) -> Self {
        Self {
            app,
            operation_id,
            cancel_flag,
            current_path: None,
            total_steps,
            completed_steps: 0,
            emit_state: ProgressEmitState::default(),
        }
    }

    pub(crate) fn set_current_path(&mut self, path: Option<String>) -> Result<(), String> {
        let flush = path.is_none();
        self.current_path = path;
        self.emit_state.mark_dirty();
        self.emit_if_due(flush)
    }

    pub(crate) fn finish_step(&mut self) -> Result<(), String> {
        // total_steps is 0 until entries are discovered, so only cap when a
        // real total is known.
        self.completed_steps = self.completed_steps.saturating_add(1);
        if self.total_steps > 0 {
            self.completed_steps = self.completed_steps.min(self.total_steps);
        }
        self.emit_state.mark_dirty();
        self.emit_if_due(false)
    }

    // rsync-style growing total: entries are counted as they are discovered
    // during the single-pass walk. No emit here — the next set_current_path /
    // finish_step carries the updated total.
    pub(crate) fn add_steps(&mut self, count: u64) {
        self.total_steps = self.total_steps.saturating_add(count);
        self.emit_state.mark_dirty();
    }

    pub(crate) fn ensure_not_cancelled(&self) -> Result<(), String> {
        if self.cancel_flag.load(AtomicOrdering::SeqCst) {
            if let Err(error) = self.emit() {
                warn!("failed to flush delete progress on cancellation: {error}");
            }
            return Err("delete cancelled".to_string());
        }
        Ok(())
    }

    fn emit_if_due(&self, force: bool) -> Result<(), String> {
        if self.emit_state.should_emit(force) {
            self.emit()?;
        }
        Ok(())
    }

    pub(crate) fn emit(&self) -> Result<(), String> {
        self.emit_state.mark_emitted();
        self.app
            .emit(
                super::DELETE_PROGRESS_EVENT,
                DeleteProgressEvent {
                    operation_id: self.operation_id.clone(),
                    current_path: self.current_path.clone(),
                    total_steps: self.total_steps,
                    completed_steps: self.completed_steps,
                },
            )
            .map_err(|error| format!("failed to emit delete progress event: {error}"))
    }
}

impl Drop for DeleteProgressTracker {
    fn drop(&mut self) {
        if self.emit_state.needs_flush() {
            if let Err(error) = self.emit() {
                warn!("failed to flush delete progress on drop: {error}");
            }
        }
    }
}

pub(crate) struct TerminalSessionSnapshot {
    pub(crate) session_id: String,
    pub(crate) title: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) terminal_kind: SessionTerminalKind,
    pub(crate) status: SessionStatus,
}

impl SessionManager {
    pub(crate) fn list_terminal_snapshots(&self) -> Result<Vec<TerminalSessionSnapshot>, String> {
        let registry = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        let mut items: Vec<TerminalSessionSnapshot> = registry
            .sessions
            .iter()
            .map(|(session_id, managed)| TerminalSessionSnapshot {
                session_id: session_id.clone(),
                title: managed.identity.title.clone(),
                host: managed.identity.host.clone(),
                port: managed.identity.port,
                username: managed.identity.username.clone(),
                terminal_kind: managed.terminal_kind,
                status: managed.status.status,
            })
            .collect();
        items.sort_by(|left, right| left.session_id.cmp(&right.session_id));
        Ok(items)
    }

    pub(crate) fn register_vim_bridge(
        &self,
        session_id: &str,
        bridge: crate::terminal_vim_bridge::BridgeClient,
    ) -> Result<(), String> {
        let mut registry = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned")?;
        if !registry.sessions.contains_key(session_id) {
            return Err("SSH terminal closed during editor bridge startup".into());
        }
        registry.vim_bridges.insert(session_id.into(), bridge);
        Ok(())
    }

    pub(crate) fn has_vim_bridge(&self, session_id: &str) -> bool {
        self.registry.lock().is_ok_and(|registry| {
            registry
                .vim_bridges
                .get(session_id)
                .is_some_and(|bridge| bridge.available())
        })
    }

    pub(crate) fn vim_bridge_attached(&self, session_id: &str) -> bool {
        self.registry.lock().is_ok_and(|registry| {
            registry
                .vim_bridges
                .get(session_id)
                .is_some_and(|bridge| bridge.attached())
        })
    }

    pub(crate) fn enqueue_vim_command(
        &self,
        session_id: &str,
        command: crate::terminal_vim_bridge::EditorCommand,
    ) -> Result<crate::terminal_vim_bridge::PendingReply, crate::terminal_vim_bridge::BridgeFailure>
    {
        use crate::terminal_vim_bridge::BridgeFailure::Unavailable;

        let registry = self.registry.lock().map_err(|_| Unavailable)?;
        let managed = registry.sessions.get(session_id).ok_or(Unavailable)?;
        let bridge = registry.vim_bridges.get(session_id).ok_or(Unavailable)?;
        let pending = bridge.enqueue(command)?;
        if let Some(waker) = managed.waker.as_ref() {
            waker.wake();
        }
        Ok(pending)
    }

    pub(crate) fn write_native_control(
        &self,
        session_id: &str,
        bytes: &[u8],
        wake_editor: bool,
    ) -> Result<(), String> {
        if bytes.len() > crate::terminal_command::protocol::MAX_MESSAGE_BYTES {
            return Err("TERMINAL_NATIVE_MESSAGE_LIMIT".into());
        }
        let mut guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned")?;
        if !guard.sessions.contains_key(session_id) {
            return Err("TERMINAL_NATIVE_TRANSPORT_UNAVAILABLE".into());
        }
        let inflight = guard
            .native_inflight
            .entry(session_id.into())
            .or_default()
            .clone();
        inflight
            .fetch_update(AtomicOrdering::AcqRel, AtomicOrdering::Acquire, |count| {
                (count < 8).then_some(count + 1)
            })
            .map_err(|_| "TERMINAL_NATIVE_BACKPRESSURE")?;
        let frame = NativeControlFrame {
            bytes: bytes.into(),
            wake_editor,
            inflight,
        };
        let managed = guard
            .sessions
            .get(session_id)
            .ok_or("TERMINAL_NATIVE_TRANSPORT_UNAVAILABLE")?;
        enqueue_session_command(managed, SessionCommand::NativeControl(frame), session_id)
    }
    #[cfg(test)]
    pub(crate) fn insert(&self, session_id: String, managed: ManagedSession) -> Result<(), String> {
        self.insert_ssh(session_id, managed, None)
    }

    pub(crate) fn insert_ssh(
        &self,
        session_id: String,
        managed: ManagedSession,
        jump_host: Option<&JumpHostConfig>,
    ) -> Result<(), String> {
        let mut guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        guard.worker_shutdowns.remove(&session_id);
        if let Some(jump_host) = jump_host {
            guard.ssh_jump_hosts.insert(
                session_id.clone(),
                (
                    jump_host.host.clone(),
                    jump_host.port,
                    jump_host.username.clone(),
                ),
            );
        } else {
            guard.ssh_jump_hosts.remove(&session_id);
        }
        guard.sessions.insert(session_id, managed);
        Ok(())
    }

    /// A local worker acknowledges only after finalizing its output and
    /// publishing transport closure. Removing the input registration is separate
    /// from waiting for that acknowledgement.
    pub(crate) fn insert_with_shutdown(
        &self,
        session_id: String,
        managed: ManagedSession,
    ) -> Result<EventSender<()>, String> {
        let (sender, receiver) = crossbeam_channel::bounded(1);
        let mut guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        guard.ssh_jump_hosts.remove(&session_id);
        guard.sessions.insert(session_id.clone(), managed);
        guard.worker_shutdowns.insert(session_id, receiver);
        Ok(sender)
    }

    /// Raw terminal input sink. Production callers must authorize a typed
    /// `TerminalInputSource` through the Agent Runtime before reaching here.
    pub(crate) fn write_session_input(&self, session_id: &str, data: String) -> Result<(), String> {
        let guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        let managed = guard
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("session {session_id} not found"))?;
        enqueue_session_command(managed, SessionCommand::Write(data), session_id)
    }

    pub(crate) fn write_session_bytes(
        &self,
        session_id: &str,
        bytes: Vec<u8>,
    ) -> Result<(), String> {
        let guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        let managed = guard
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("session {session_id} not found"))?;
        enqueue_session_command(managed, SessionCommand::WriteBytes(bytes), session_id)
    }

    pub(crate) fn resize(&self, session_id: &str, cols: u32, rows: u32) -> Result<(), String> {
        let guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        let managed = guard
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("session {session_id} not found"))?;
        enqueue_session_command(managed, SessionCommand::Resize { cols, rows }, session_id)
            .map_err(|error| error.to_string())
    }

    pub(crate) fn close(&self, session_id: &str) -> Result<(), String> {
        self.close_with_completion(session_id).map(|_| ())
    }

    pub(crate) fn cancel_pending_ssh(&self, session_id: &str) -> Result<bool, String> {
        let mut guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        // Readiness commits under this same lock and may already have retired
        // the predecessor. A completed replacement must reach the caller.
        if !guard.sessions.get(session_id).is_some_and(|session| {
            session.terminal_kind == SessionTerminalKind::Remote
                && session.status.status == SessionStatus::Connecting
        }) {
            return Ok(false);
        }
        let _ = Self::remove_and_close_session(&mut guard, session_id);
        Ok(true)
    }

    pub(crate) fn close_with_completion(
        &self,
        session_id: &str,
    ) -> Result<Option<EventReceiver<()>>, String> {
        let mut guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        Ok(Self::remove_and_close_session(&mut guard, session_id))
    }

    fn remove_and_close_session(
        guard: &mut SessionRegistry,
        session_id: &str,
    ) -> Option<EventReceiver<()>> {
        let managed = guard.sessions.remove(session_id)?;
        guard.ssh_jump_hosts.remove(session_id);
        guard.vim_bridges.remove(session_id);
        let completion = guard.worker_shutdowns.remove(session_id);
        guard.native_inflight.remove(session_id);
        // A disconnected command channel means its worker has already exited.
        // Missing sessions and exited workers both satisfy the close request.
        if managed.sender.send(SessionCommand::Close).is_ok() {
            if let Some(waker) = managed.waker.as_ref() {
                waker.wake();
            }
        }
        completion
    }

    pub(crate) fn status(&self, session_id: &str) -> Result<StatusEvent, String> {
        let guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        guard
            .sessions
            .get(session_id)
            .map(|managed| managed.status.clone())
            .ok_or_else(|| format!("session {session_id} not found"))
    }

    pub(crate) fn target_state(&self, session_id: &str) -> Result<SessionTargetState, String> {
        let guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        let managed = guard
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("session {session_id} not found"))?;
        Ok(SessionTargetState {
            terminal_kind: managed.terminal_kind,
            identity: managed.identity.clone(),
            status: managed.status.status,
        })
    }

    pub(crate) fn matches_connected_ssh_route(
        &self,
        session_id: &str,
        connection: &RemoteConnectionRequest,
    ) -> bool {
        let Ok(guard) = self.registry.lock() else {
            return false;
        };
        let jump = guard
            .ssh_jump_hosts
            .get(session_id)
            .map(|(host, port, username)| (host.as_str(), *port, username.as_str()));
        let requested_jump = connection
            .jump_host
            .as_ref()
            .map(|jump| (jump.host.as_str(), jump.port, jump.username.as_str()));
        jump == requested_jump
            && guard.sessions.get(session_id).is_some_and(|session| {
                session.terminal_kind == SessionTerminalKind::Remote
                    && session.status.status == SessionStatus::Connected
                    && session.identity.host == connection.host
                    && session.identity.port == connection.port
                    && session.identity.username == connection.username
            })
    }

    pub(crate) fn has_remote_account(
        &self,
        host: &str,
        port: u16,
        username: &str,
    ) -> Result<bool, String> {
        let guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned")?;
        Ok(guard.sessions.values().any(|session| {
            session.terminal_kind == SessionTerminalKind::Remote
                && session.identity.host.eq_ignore_ascii_case(host)
                && session.identity.port == port
                && session.identity.username == username
        }))
    }

    /// Keep close/status changes from racing the durable conversation rebind.
    /// Missing predecessors are expected after restart; registry failures are not.
    pub(crate) fn with_reconnect_targets<T>(
        &self,
        previous: &str,
        current: &str,
        commit: impl FnOnce(Option<SessionTargetState>, SessionTargetState) -> Result<T, String>,
    ) -> Result<T, String> {
        let guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        let state = |managed: &ManagedSession| SessionTargetState {
            terminal_kind: managed.terminal_kind,
            identity: managed.identity.clone(),
            status: managed.status.status,
        };
        let current = guard
            .sessions
            .get(current)
            .ok_or("TERMINAL_RECONNECT_UNVERIFIED: current terminal was not found")?;
        commit(guard.sessions.get(previous).map(state), state(current))
    }

    pub(crate) fn set_status(&self, session_id: &str, status: StatusEvent) -> Result<(), String> {
        let mut guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        let managed = guard
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| format!("session {session_id} not found"))?;
        managed.status = status;
        Ok(())
    }

    /// Commit readiness while holding the same lock used by close(). A cancelled
    /// or expired attempt cannot publish a connected status first.
    pub(crate) fn commit_connection_ready(
        &self,
        session_id: &str,
        validate: impl FnOnce() -> Result<(), String>,
    ) -> Result<StatusEvent, String> {
        let mut guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned")?;
        let managed = guard
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| "SSH connection cancelled".to_string())?;
        validate()?;
        let event = StatusEvent {
            session_id: session_id.to_string(),
            status: SessionStatus::Connected,
            message: Some("shell ready".to_string()),
        };
        managed.status = event.clone();
        Ok(event)
    }

    pub(crate) fn mark_output_ready(&self, session_id: &str) -> Result<(), String> {
        let guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        let managed = guard
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("session {session_id} not found"))?;
        #[cfg(windows)]
        if managed.terminal_kind == SessionTerminalKind::Local {
            enqueue_session_command(managed, SessionCommand::StartupReady, session_id)?;
        }
        managed.output_ready.store(true, AtomicOrdering::Relaxed);
        managed.wake_for_output_state_change();
        Ok(())
    }

    pub(crate) fn set_output_paused(&self, session_id: &str, paused: bool) -> Result<(), String> {
        let guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        let managed = guard
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("session {session_id} not found"))?;
        managed.output_paused.store(paused, AtomicOrdering::Relaxed);
        managed.wake_for_output_state_change();
        Ok(())
    }

    pub(crate) fn release_closed_resources(&self, session_id: &str) {
        let Ok(mut guard) = self.registry.lock() else {
            return;
        };
        if let Some(managed) = guard.sessions.get_mut(session_id) {
            managed.waker = None;
            managed.output_state_sender = None;
        }
        guard.ssh_jump_hosts.remove(session_id);
        guard.vim_bridges.remove(session_id);
        guard.native_inflight.remove(session_id);
        guard.worker_shutdowns.remove(session_id);
    }

    pub(crate) fn remove(&self, session_id: &str) -> Result<(), String> {
        let mut guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        guard.sessions.remove(session_id);
        guard.ssh_jump_hosts.remove(session_id);
        guard.native_inflight.remove(session_id);
        guard.worker_shutdowns.remove(session_id);
        guard.vim_bridges.remove(session_id);
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn session_count(&self) -> Result<usize, String> {
        let guard = self
            .registry
            .lock()
            .map_err(|_| "session registry poisoned".to_string())?;
        Ok(guard.sessions.len())
    }
}

fn enqueue_session_command(
    managed: &ManagedSession,
    command: SessionCommand,
    session_id: &str,
) -> Result<(), String> {
    managed
        .sender
        .send(command)
        .map_err(|_| format!("session {session_id} transport unavailable"))?;
    if let Some(waker) = managed.waker.as_ref() {
        waker.wake();
    }
    Ok(())
}

impl ManagedSession {
    fn wake_for_output_state_change(&self) {
        if let Some(sender) = self.output_state_sender.as_ref() {
            // The flag itself is authoritative. A full queue already contains
            // a wakeup, so coalescing this notification cannot lose state.
            let _ = sender.try_send(());
        } else if let Some(waker) = self.waker.as_ref() {
            waker.wake();
        }
    }
}

#[cfg(test)]
mod session_manager_tests {
    use super::{
        ManagedSession, SessionCommand, SessionCommandSender, SessionIdentity, SessionManager,
        SessionStatus, SessionTerminalKind, StatusEvent,
    };
    use crossbeam_channel::{bounded, unbounded, Receiver, Sender as EventSender};
    use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
    use std::sync::Arc;

    fn managed_session(sender: EventSender<SessionCommand>) -> ManagedSession {
        ManagedSession {
            sender: SessionCommandSender::Event(sender),
            waker: None,
            output_state_sender: None,
            status: StatusEvent {
                session_id: "local-1".to_string(),
                status: SessionStatus::Connecting,
                message: None,
            },
            output_ready: Arc::new(AtomicBool::new(false)),
            output_paused: Arc::new(AtomicBool::new(false)),
            terminal_kind: SessionTerminalKind::Local,
            identity: SessionIdentity {
                title: "Local".to_string(),
                host: "local".to_string(),
                port: 0,
                username: "tester".to_string(),
            },
        }
    }

    fn written_data(receiver: &Receiver<SessionCommand>) -> Vec<String> {
        receiver
            .try_iter()
            .filter_map(|command| match command {
                SessionCommand::Write(data) => Some(data),
                SessionCommand::WriteBytes(_)
                | SessionCommand::NativeControl(_)
                | SessionCommand::Resize { .. }
                | SessionCommand::StartupReady
                | SessionCommand::Close => None,
            })
            .collect()
    }

    #[test]
    fn expired_readiness_validation_preserves_connecting_status() {
        let manager = SessionManager::default();
        let (sender, _receiver) = unbounded::<SessionCommand>();
        manager
            .insert("local-1".into(), managed_session(sender))
            .unwrap();
        let _guard = crate::connection::terminal_deadline::TerminalConnectionGuard::new(
            std::time::Instant::now() - std::time::Duration::from_millis(1),
            || false,
        );
        let error = manager
            .commit_connection_ready("local-1", crate::connection::terminal_deadline::complete)
            .unwrap_err();
        assert!(error.contains("timed out"));
        assert!(matches!(
            manager.status("local-1").unwrap().status,
            SessionStatus::Connecting
        ));
    }

    #[test]
    fn closed_session_cannot_commit_readiness() {
        let manager = SessionManager::default();
        let (sender, receiver) = unbounded::<SessionCommand>();
        manager
            .insert("local-1".into(), managed_session(sender))
            .unwrap();
        manager.close("local-1").unwrap();
        assert!(matches!(receiver.recv().unwrap(), SessionCommand::Close));
        assert!(manager
            .commit_connection_ready("local-1", || panic!(
                "closed session must not validate readiness"
            ))
            .unwrap_err()
            .contains("cancelled"));
    }

    #[test]
    fn ssh_cancellation_and_readiness_have_a_single_winner() {
        for committed in [false, true] {
            let manager = SessionManager::default();
            let (sender, receiver) = unbounded::<SessionCommand>();
            let mut session = managed_session(sender);
            session.terminal_kind = SessionTerminalKind::Remote;
            let id = session.status.session_id.clone();
            manager.insert(id.clone(), session).unwrap();

            if committed {
                manager.commit_connection_ready(&id, || Ok(())).unwrap();
            }
            assert_eq!(manager.cancel_pending_ssh(&id).unwrap(), !committed);
            if committed {
                assert_eq!(
                    manager.status(&id).unwrap().status,
                    SessionStatus::Connected
                );
                assert!(receiver.try_recv().is_err());
            } else {
                assert!(matches!(
                    receiver.try_recv().unwrap(),
                    SessionCommand::Close
                ));
                assert!(manager.commit_connection_ready(&id, || Ok(())).is_err());
            }
        }
    }

    #[test]
    fn stores_and_updates_latest_session_status() {
        let manager = SessionManager::default();
        let (sender, _receiver) = unbounded::<SessionCommand>();
        manager
            .insert("local-1".to_string(), managed_session(sender))
            .unwrap();

        manager
            .set_status(
                "local-1",
                StatusEvent {
                    session_id: "local-1".to_string(),
                    status: SessionStatus::Connected,
                    message: Some("ready".to_string()),
                },
            )
            .unwrap();

        let status = manager.status("local-1").unwrap();
        assert_eq!(status.status, SessionStatus::Connected);
        assert_eq!(status.message.as_deref(), Some("ready"));
    }

    #[test]
    fn output_state_flags_and_wakeups_are_bounded() {
        let manager = SessionManager::default();
        let (sender, _receiver) = unbounded::<SessionCommand>();
        let (state_sender, state_receiver) = bounded(1);
        let mut managed = managed_session(sender);
        let ready = managed.output_ready.clone();
        let paused = managed.output_paused.clone();
        managed.output_state_sender = Some(state_sender);
        manager.insert("local-1".to_string(), managed).unwrap();

        manager.mark_output_ready("local-1").unwrap();
        manager.set_output_paused("local-1", true).unwrap();
        manager.set_output_paused("local-1", false).unwrap();

        assert!(ready.load(AtomicOrdering::Relaxed));
        assert!(!paused.load(AtomicOrdering::Relaxed));
        assert_eq!(state_receiver.len(), 1);
    }

    #[test]
    fn writes_resizes_and_closes_an_ordinary_terminal() {
        let manager = SessionManager::default();
        let (sender, receiver) = unbounded();
        manager
            .insert("local-1".to_string(), managed_session(sender))
            .unwrap();

        manager
            .write_session_input("local-1", "echo user\\n".to_string())
            .unwrap();
        assert_eq!(written_data(&receiver), vec!["echo user\\n"]);

        manager.resize("local-1", 120, 40).unwrap();
        manager.close("local-1").unwrap();
        assert!(matches!(
            receiver.recv().unwrap(),
            SessionCommand::Resize {
                cols: 120,
                rows: 40
            }
        ));
        assert!(matches!(receiver.recv().unwrap(), SessionCommand::Close));
        assert!(manager.status("local-1").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn local_startup_ready_follows_the_resize_in_the_worker_queue() {
        let manager = SessionManager::default();
        let (sender, receiver) = unbounded();
        manager
            .insert("local-startup".into(), managed_session(sender))
            .unwrap();
        manager.resize("local-startup", 199, 37).unwrap();
        manager.mark_output_ready("local-startup").unwrap();
        assert!(matches!(
            receiver.recv().unwrap(),
            SessionCommand::Resize {
                cols: 199,
                rows: 37
            }
        ));
        assert!(matches!(
            receiver.recv().unwrap(),
            SessionCommand::StartupReady
        ));
        assert!(receiver.try_recv().is_err());
    }

    #[cfg(not(windows))]
    #[test]
    fn local_output_readiness_does_not_send_a_windows_startup_command() {
        let manager = SessionManager::default();
        let (sender, receiver) = unbounded();
        let managed = managed_session(sender);
        let ready = managed.output_ready.clone();
        manager.insert("local-startup".into(), managed).unwrap();
        manager.resize("local-startup", 199, 37).unwrap();
        manager.mark_output_ready("local-startup").unwrap();
        assert!(ready.load(AtomicOrdering::Relaxed));
        assert!(matches!(
            receiver.recv().unwrap(),
            SessionCommand::Resize {
                cols: 199,
                rows: 37
            }
        ));
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn remote_output_readiness_does_not_send_a_local_startup_command() {
        let manager = SessionManager::default();
        let (sender, receiver) = unbounded();
        let mut managed = managed_session(sender);
        managed.terminal_kind = SessionTerminalKind::Remote;
        let ready = managed.output_ready.clone();
        manager.insert("remote-startup".into(), managed).unwrap();
        manager.mark_output_ready("remote-startup").unwrap();
        assert!(ready.load(AtomicOrdering::Relaxed));
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn closing_a_missing_or_already_closed_session_is_idempotent() {
        let manager = SessionManager::default();
        manager.close("missing").unwrap();
        let (sender, receiver) = unbounded();
        manager
            .insert("local-1".into(), managed_session(sender))
            .unwrap();
        manager.close("local-1").unwrap();
        manager.close("local-1").unwrap();
        assert!(matches!(receiver.recv().unwrap(), SessionCommand::Close));
        assert!(receiver.try_recv().is_err());
        assert!(manager.status("local-1").is_err());
    }

    #[test]
    fn closing_an_exited_worker_removes_only_its_session() {
        let manager = SessionManager::default();
        let (sender, receiver) = unbounded();
        manager
            .insert("local-1".into(), managed_session(sender))
            .unwrap();
        drop(receiver);
        let (other_sender, other_receiver) = unbounded();
        manager
            .insert("other".into(), managed_session(other_sender))
            .unwrap();
        manager.close("local-1").unwrap();
        assert!(manager.status("local-1").is_err());
        assert!(manager.status("other").is_ok());
        assert!(other_receiver.try_recv().is_err());
    }

    #[test]
    fn concurrent_closes_send_one_command_and_both_succeed() {
        let manager = SessionManager::default();
        let (sender, receiver) = unbounded();
        manager
            .insert("local-1".into(), managed_session(sender))
            .unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let manager = manager.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    manager.close("local-1")
                })
            })
            .collect();
        barrier.wait();
        for worker in workers {
            worker.join().unwrap().unwrap();
        }
        assert!(matches!(receiver.recv().unwrap(), SessionCommand::Close));
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn close_does_not_hide_registry_failures() {
        let manager = SessionManager::default();
        let registry = manager.registry.clone();
        assert!(std::thread::spawn(move || {
            let _guard = registry.lock().unwrap();
            panic!("poison the registry to exercise its actual failure path");
        })
        .join()
        .is_err());
        assert_eq!(
            manager.close("missing").unwrap_err(),
            "session registry poisoned"
        );
    }
}
#[cfg(test)]
mod tests {
    use super::{
        crossed_progress_total, should_emit_progress, AuthMethod, CancellationRegistry,
        JumpHostConfig, ProgressEmitState, RemoteConnectionRequest,
        RemoteFileReadCancellationRegistry, PROGRESS_EMIT_INTERVAL,
        REMOTE_FILE_READ_CANCELLATION_TOMBSTONE_LIMIT,
    };
    use std::sync::atomic::Ordering as AtomicOrdering;
    use std::time::{Duration, Instant};

    #[test]
    fn remote_connection_request_debug_redacts_secrets() {
        let request = RemoteConnectionRequest {
            host: "example.com".to_string(),
            port: 22,
            username: "alice".to_string(),
            auth_method: AuthMethod::Password,
            password: Some("super-secret-password".to_string()),
            keychain_key_id: None,
            private_key_data: Some("private-key-body".to_string()),
            passphrase: Some("secret-passphrase".to_string()),
            identity_files: None,
            jump_host: Some(JumpHostConfig {
                host: "jump.example.com".to_string(),
                port: 22,
                username: "jump".to_string(),
                auth_method: AuthMethod::Key,
                password: Some("jump-secret-password".to_string()),
                keychain_key_id: None,
                private_key_data: Some("jump-key-body".to_string()),
                passphrase: Some("jump-secret-passphrase".to_string()),
            }),
            transport_mode: crate::models::SshTransportMode::Builtin,
            openssh_alias: None,
            remote_helper_mode: crate::models::RemoteHelperMode::Off,
        };

        let debug = format!("{request:?}");

        for secret in [
            "super-secret-password",
            "private-key-body",
            "secret-passphrase",
            "jump-secret-password",
            "jump-key-body",
            "jump-secret-passphrase",
        ] {
            assert!(!debug.contains(secret), "debug output leaks {secret}");
        }
        assert!(debug.contains("***"));
        assert!(debug.contains("example.com"));
    }

    #[test]
    fn register_duplicate_operation_id_replaces_without_failing() {
        let registry = CancellationRegistry::new("test");
        let first = registry.register("op-1".to_string()).unwrap();
        let second = registry.register("op-1".to_string()).unwrap();

        // A duplicate registration cancels the superseded flag so it cannot
        // run as an uncancellable orphan, while keeping the new flag active.
        assert!(first.load(AtomicOrdering::SeqCst));
        assert!(!second.load(AtomicOrdering::SeqCst));

        // Cleanup for the stale flag must not remove the newer registration.
        registry.remove_if_current("op-1", &first).unwrap();
        registry.cancel("op-1").unwrap();
        assert!(second.load(AtomicOrdering::SeqCst));
        registry.remove_if_current("op-1", &second).unwrap();
    }

    #[test]
    fn cancellation_registry_observes_cancel_before_register() {
        let registry = CancellationRegistry::new("upload");

        registry.cancel("early-op").unwrap();
        let flag = registry.register("early-op".to_string()).unwrap();

        assert!(flag.load(AtomicOrdering::SeqCst));
    }

    #[test]
    fn cancellation_registry_completed_cancel_is_idempotent_and_allows_retry_reuse() {
        let registry = CancellationRegistry::new("upload");
        let first = registry.register("retry-op".to_string()).unwrap();
        registry.remove("retry-op").unwrap();

        // Late cancel after removal must not turn into a pending cancel for retries.
        registry.cancel("retry-op").unwrap();
        assert!(!first.load(AtomicOrdering::SeqCst));

        let retry_flag = registry.register("retry-op".to_string()).unwrap();
        assert!(!retry_flag.load(AtomicOrdering::SeqCst));
        registry.cancel("retry-op").unwrap();
        assert!(retry_flag.load(AtomicOrdering::SeqCst));
    }

    #[test]
    fn remote_file_read_cancel_before_register_is_observed() {
        let registry = RemoteFileReadCancellationRegistry::default();

        registry.cancel("preview-1").unwrap();
        registry.cancel("preview-1").unwrap();
        let flag = registry.register("preview-1".to_string()).unwrap();

        assert!(flag.load(AtomicOrdering::SeqCst));
    }

    #[test]
    fn completed_remote_file_read_cancel_is_idempotent_and_does_not_poison_reuse() {
        let registry = RemoteFileReadCancellationRegistry::default();
        let first = registry.register("open-1".to_string()).unwrap();
        registry.remove("open-1", &first).unwrap();

        registry.cancel("open-1").unwrap();
        registry.cancel("open-1").unwrap();
        assert!(!first.load(AtomicOrdering::SeqCst));

        let reused = registry.register("open-1".to_string()).unwrap();
        assert!(!reused.load(AtomicOrdering::SeqCst));
        registry.cancel("open-1").unwrap();
        assert!(reused.load(AtomicOrdering::SeqCst));
    }

    #[test]
    fn stale_remote_file_read_completion_does_not_remove_new_registration() {
        let registry = RemoteFileReadCancellationRegistry::default();
        let first = registry.register("preview-duplicate".to_string()).unwrap();
        let second = registry.register("preview-duplicate".to_string()).unwrap();

        assert!(first.load(AtomicOrdering::SeqCst));
        registry.remove("preview-duplicate", &first).unwrap();
        registry.cancel("preview-duplicate").unwrap();

        assert!(second.load(AtomicOrdering::SeqCst));
    }

    #[test]
    fn remote_file_read_pending_cancellations_are_bounded() {
        let registry = RemoteFileReadCancellationRegistry::default();
        for index in 0..=REMOTE_FILE_READ_CANCELLATION_TOMBSTONE_LIMIT {
            registry.cancel(&format!("preview-{index}")).unwrap();
        }

        let state = registry.state.lock().unwrap();
        assert!(state.tombstones.len() <= REMOTE_FILE_READ_CANCELLATION_TOMBSTONE_LIMIT);
        assert!(state.tombstone_order.len() <= REMOTE_FILE_READ_CANCELLATION_TOMBSTONE_LIMIT);
    }

    #[test]
    fn progress_emit_coalesces_a_burst_until_the_interval_reopens() {
        let state = ProgressEmitState::default();
        let started_at = Instant::now();
        let mut emitted = 0;

        for _ in 0..1_000 {
            state.mark_dirty();
            if state.should_emit_at(started_at, false) {
                state.mark_emitted_at(started_at);
                emitted += 1;
            }
        }
        assert_eq!(emitted, 1, "one interval emitted more than one snapshot");

        state.mark_dirty();
        assert!(!state.should_emit_at(
            started_at + PROGRESS_EMIT_INTERVAL - Duration::from_nanos(1),
            false,
        ));
        let next_interval = started_at + PROGRESS_EMIT_INTERVAL;
        if state.should_emit_at(next_interval, false) {
            state.mark_emitted_at(next_interval);
            emitted += 1;
        }
        assert_eq!(emitted, 2);
    }

    #[test]
    fn progress_completion_forces_only_the_first_total_crossing() {
        let total = 100;
        let mut previous = 0;
        let mut forced = 0;

        for current in [40, 100, 140, u64::MAX] {
            forced += u32::from(crossed_progress_total(previous, current, total));
            previous = current;
        }

        assert_eq!(forced, 1);
        assert!(!crossed_progress_total(0, 0, 0));
    }

    #[test]
    fn progress_emit_force_flushes_inside_interval() {
        let state = ProgressEmitState::default();
        let started_at = Instant::now();
        state.mark_dirty();
        assert!(should_emit_progress(None, started_at, false));
        assert!(state.should_emit_at(started_at, false));
        state.mark_emitted_at(started_at);

        state.mark_dirty();
        let inside_interval = started_at + Duration::from_millis(1);
        assert!(!state.should_emit_at(inside_interval, false));
        assert!(state.needs_flush());
        assert!(state.should_emit_at(inside_interval, true));

        state.mark_emitted_at(inside_interval);
        assert!(!state.needs_flush());
    }

    #[test]
    fn transfer_progress_phase_forces_immediate_emit_and_serializes_camel_case() {
        #[derive(Clone, Default)]
        struct RecordingEmitter(std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>);

        impl super::TransferEventEmitter for RecordingEmitter {
            fn emit_transfer_event<S: serde::Serialize + Clone>(
                &self,
                _event: &str,
                payload: S,
            ) -> Result<(), String> {
                self.0
                    .lock()
                    .unwrap()
                    .push(serde_json::to_value(payload).unwrap());
                Ok(())
            }
        }

        let emitter = RecordingEmitter::default();
        let mut tracker = super::UploadProgressTracker::new(
            emitter.clone(),
            "op-phase".to_string(),
            std::sync::Arc::default(),
            super::UploadScanStats {
                total_bytes: 10,
                total_steps: 1,
                total_files: 1,
            },
        );
        tracker.emit().unwrap();
        tracker
            .set_phase(super::TransferProgressPhase::Finalizing)
            .unwrap();
        tracker
            .set_phase(super::TransferProgressPhase::Finalizing)
            .unwrap();
        tracker
            .set_phase(super::TransferProgressPhase::Transferring)
            .unwrap();

        let events = emitter.0.lock().unwrap();
        let phases: Vec<&str> = events
            .iter()
            .map(|event| event["phase"].as_str().unwrap())
            .collect();
        assert_eq!(phases, vec!["transferring", "finalizing", "transferring"]);
    }
}

// --- Database row types ---

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfileRow {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) auth_method: ProfileAuthMethod,
    pub(crate) keychain_key_id: Option<String>,
    pub(crate) jump_host_config: Option<String>,
    #[serde(default)]
    pub(crate) transport_mode: SshTransportMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) openssh_alias: Option<String>,
    #[serde(default)]
    pub(crate) remote_helper_mode: RemoteHelperMode,
    #[serde(default)]
    pub(crate) organization_json: Option<String>,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SftpBookmarkRow {
    pub(crate) id: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) path: String,
    pub(crate) side: String,
    pub(crate) label: Option<String>,
    pub(crate) created_at: i64,
}
