use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const NATIVE_TOOL_CONTRACT_VERSION: u8 = 3;
pub const MAX_WRITE_FILE_CONTENT_BYTES: usize = 128 * 1024;
pub const MAX_EDIT_FILE_CONTENT_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AgentPermissionModeNative {
    Plan,
    RequestApproval,
    ScopedAutopilot,
    Operator,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AgentTargetKindNative {
    Local,
    Remote,
    Process,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AgentToolTargetNative {
    Local {
        target_id: String,
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
    },
    Remote {
        target_id: String,
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        profile_id: Option<String>,
        host: String,
        port: u16,
        username: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        root_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        local_root: Option<String>,
    },
    Process {
        target_id: String,
        owner_target_id: String,
        process_handle: String,
    },
}

impl AgentToolTargetNative {
    pub fn target_id(&self) -> &str {
        match self {
            Self::Local { target_id, .. }
            | Self::Remote { target_id, .. }
            | Self::Process { target_id, .. } => target_id,
        }
    }

    pub fn kind(&self) -> AgentTargetKindNative {
        match self {
            Self::Local { .. } => AgentTargetKindNative::Local,
            Self::Remote { .. } => AgentTargetKindNative::Remote,
            Self::Process { .. } => AgentTargetKindNative::Process,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentRequestNative {
    pub contract_version: u8,
    pub request_id: String,
    pub user_session_id: String,
    pub task_id: String,
    pub goal: String,
    pub success_criteria: Vec<String>,
    pub targets: Vec<AgentToolTargetNative>,
    pub permission_mode: AgentPermissionModeNative,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentToolCallNative {
    pub request_id: String,
    pub call_id: String,
    pub tool_name: String,
    pub arguments: Value,
    pub target: AgentToolTargetNative,
    pub capability_id: String,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AgentEffectKindNative {
    None,
    ReadOnly,
    SensitiveRead,
    StateChange,
    Destructive,
    ExternalSideEffect,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentObservedEffectNative {
    pub kind: AgentEffectKindNative,
    pub target_id: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub network_destinations: Vec<AgentNetworkDestinationNative>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentNetworkDestinationNative {
    pub protocol: String,
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentArtifactRefNative {
    pub artifact_id: String,
    pub kind: AgentArtifactKindNative,
    pub media_type: String,
    pub byte_length: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AgentArtifactKindNative {
    Text,
    Binary,
    Diff,
    Log,
    Report,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AgentToolResultStatusNative {
    Completed,
    Rejected,
    Failed,
    TimedOut,
    Cancelled,
    Uncertain,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentToolResultNative {
    pub request_id: String,
    pub call_id: String,
    pub tool_name: String,
    pub target_id: String,
    pub status: AgentToolResultStatusNative,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<AgentArtifactRefNative>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub effects: Vec<AgentObservedEffectNative>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AgentExecutionChannelNative {
    Direct,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecCommandArgumentsNative {
    pub command: String,
    pub explanation: String,
    pub channel: AgentExecutionChannelNative,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub background: Option<bool>,
    #[serde(default)]
    pub elevated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sudo_operation: Option<crate::sudo_policy::SudoOperationGrant>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TerminalExecuteArgumentsNative {
    pub command: String,
    pub explanation: String,
    #[serde(default)]
    pub background: bool,
    #[serde(default)]
    pub handoff_to_user: bool,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HttpProbeMethodNative {
    #[default]
    #[serde(alias = "GET")]
    Get,
    #[serde(alias = "HEAD")]
    Head,
    #[serde(alias = "POST")]
    Post,
    #[serde(alias = "PUT")]
    Put,
    #[serde(alias = "PATCH")]
    Patch,
    #[serde(alias = "DELETE")]
    Delete,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProbeHttpArgumentsNative {
    #[serde(default)]
    pub method: HttpProbeMethodNative,
    pub port: u16,
    pub path: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub content_type: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub max_bytes: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadTerminalArgumentsNative {}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TerminalInteractiveInputKindNative {
    Text,
    Key,
    Paste,
    Interrupt,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TerminalKeyNative {
    Enter,
    Escape,
    Tab,
    Backspace,
    Delete,
    ArrowUp,
    ArrowDown,
    ArrowLeft,
    ArrowRight,
    Home,
    End,
    PageUp,
    PageDown,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteTerminalInputArgumentsNative {
    pub input_kind: TerminalInteractiveInputKindNative,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub key: Option<TerminalKeyNative>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitTerminalArgumentsNative {
    #[serde(default)]
    pub after_screen_version: Option<u64>,
    #[serde(default)]
    pub after_output_sequence: Option<u64>,
    #[serde(default)]
    pub after_lifecycle_sequence: Option<u64>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub case_sensitive: Option<bool>,
    #[serde(default)]
    pub idle_ms: Option<u64>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteStdinArgumentsNative {
    pub input: String,
    #[serde(default)]
    pub close: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitProcessArgumentsNative {
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub max_output_bytes: Option<u64>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ProcessSignalNative {
    Interrupt,
    #[default]
    Terminate,
    Kill,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KillProcessArgumentsNative {
    #[serde(default)]
    pub signal: ProcessSignalNative,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileEncodingNative {
    #[default]
    Utf8,
    Base64,
    MetadataOnly,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrashFileArgumentsNative {
    pub path: String,
    pub expected_sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadFileArgumentsNative {
    pub path: String,
    #[serde(default)]
    pub encoding: FileEncodingNative,
    #[serde(default)]
    pub offset: Option<u64>,
    #[serde(default)]
    pub max_bytes: Option<u64>,
    #[serde(default)]
    pub start_line: Option<u64>,
    #[serde(default)]
    pub end_line: Option<u64>,
    #[serde(default)]
    pub line_numbers: Option<bool>,
    #[serde(default)]
    pub expected_sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListDirectoryArgumentsNative {
    pub path: String,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub page_size: Option<u16>,
    #[serde(default)]
    pub include_hidden: Option<bool>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SearchModeNative {
    #[default]
    Content,
    FileName,
    Both,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchTextArgumentsNative {
    pub path: String,
    pub query: String,
    #[serde(default)]
    pub mode: SearchModeNative,
    #[serde(default)]
    pub case_sensitive: Option<bool>,
    #[serde(default)]
    pub regex: Option<bool>,
    #[serde(default)]
    pub context_lines: Option<u8>,
    #[serde(default)]
    pub globs: Vec<String>,
    #[serde(default)]
    pub max_results: Option<u16>,
    #[serde(default)]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteFileAbsentPreconditionNative {
    pub must_not_exist: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteFileDigestPreconditionNative {
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum WriteFilePreconditionNative {
    MustNotExist(WriteFileAbsentPreconditionNative),
    MatchSha256(WriteFileDigestPreconditionNative),
}

fn default_write_file_precondition() -> WriteFilePreconditionNative {
    WriteFilePreconditionNative::MustNotExist(WriteFileAbsentPreconditionNative {
        must_not_exist: true,
    })
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteFileArgumentsNative {
    pub path: String,
    pub content: String,
    #[serde(default = "default_write_file_precondition")]
    pub precondition: WriteFilePreconditionNative,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditFileReplacementNative {
    pub old_string: String,
    pub new_string: String,
    #[serde(default)]
    pub replace_all: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditFileArgumentsNative {
    pub path: String,
    #[serde(default)]
    pub old_string: Option<String>,
    #[serde(default)]
    pub new_string: Option<String>,
    #[serde(default)]
    pub replace_all: Option<bool>,
    #[serde(default)]
    pub edits: Option<Vec<EditFileReplacementNative>>,
    pub precondition: WriteFileDigestPreconditionNative,
}

impl EditFileArgumentsNative {
    pub fn normalized_edits(&self) -> Result<Vec<EditFileReplacementNative>, String> {
        let has_single =
            self.old_string.is_some() || self.new_string.is_some() || self.replace_all.is_some();
        match (&self.edits, has_single) {
            (Some(_), true) => {
                Err("edit_file accepts either oldString/newString or edits[], not both".into())
            }
            (Some(edits), false) => {
                if edits.is_empty() || edits.len() > 16 {
                    return Err("edit_file edits must contain between 1 and 16 replacements".into());
                }
                Ok(edits.clone())
            }
            (None, _) => {
                let old_string = self.old_string.clone().ok_or_else(|| {
                    "edit_file requires oldString and newString (or edits[])".to_string()
                })?;
                let new_string = self.new_string.clone().ok_or_else(|| {
                    "edit_file requires oldString and newString (or edits[])".to_string()
                })?;
                Ok(vec![EditFileReplacementNative {
                    old_string,
                    new_string,
                    replace_all: self.replace_all,
                }])
            }
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchPreconditionNative {
    pub path: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApplyPatchArgumentsNative {
    pub patch: String,
    pub preconditions: Vec<PatchPreconditionNative>,
    #[serde(default)]
    pub dry_run: Option<bool>,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TransferDirectionNative {
    Upload,
    Download,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferFileArgumentsNative {
    pub direction: TransferDirectionNative,
    pub source_path: String,
    pub destination_path: String,
    #[serde(default)]
    pub overwrite: bool,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub destination_sha256: Option<String>,
    #[serde(default)]
    pub max_bytes: Option<u64>,
}
