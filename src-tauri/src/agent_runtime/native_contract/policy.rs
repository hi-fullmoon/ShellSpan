use serde::de::DeserializeOwned;

use crate::terminal_vim_bridge::{self as vim, EditorTarget, InsertArguments};

use super::types::{
    AgentEffectKindNative, AgentObservedEffectNative, AgentRequestNative, AgentTargetKindNative,
    AgentToolCallNative, AgentToolTargetNative, ApplyPatchArgumentsNative, EditFileArgumentsNative,
    ExecCommandArgumentsNative, KillProcessArgumentsNative, ListDirectoryArgumentsNative,
    ProbeHttpArgumentsNative, ReadFileArgumentsNative, ReadTerminalArgumentsNative,
    SearchTextArgumentsNative, TerminalExecuteArgumentsNative, TerminalInteractiveInputKindNative,
    TransferFileArgumentsNative, TrashFileArgumentsNative, WaitProcessArgumentsNative,
    WaitTerminalArgumentsNative, WriteFileArgumentsNative, WriteFilePreconditionNative,
    WriteStdinArgumentsNative, WriteTerminalInputArgumentsNative, MAX_WRITE_FILE_CONTENT_BYTES,
    NATIVE_TOOL_CONTRACT_VERSION,
};

pub enum AgentToolEffectModeNative {
    Fixed,
    NativeClassifier,
}

pub struct AgentToolDescriptorNative {
    pub name: &'static str,
    pub target_kinds: &'static [AgentTargetKindNative],
    pub effect_mode: AgentToolEffectModeNative,
    pub allowed_effects: &'static [AgentEffectKindNative],
}

const LOCAL_REMOTE: &[AgentTargetKindNative] =
    &[AgentTargetKindNative::Local, AgentTargetKindNative::Remote];
const PROCESS: &[AgentTargetKindNative] = &[AgentTargetKindNative::Process];
const REMOTE: &[AgentTargetKindNative] = &[AgentTargetKindNative::Remote];
const READ_ONLY: &[AgentEffectKindNative] = &[AgentEffectKindNative::ReadOnly];
const SENSITIVE_READ: &[AgentEffectKindNative] = &[AgentEffectKindNative::SensitiveRead];
const STATE_CHANGE: &[AgentEffectKindNative] = &[AgentEffectKindNative::StateChange];
const PATCH_EFFECTS: &[AgentEffectKindNative] = &[
    AgentEffectKindNative::StateChange,
    AgentEffectKindNative::Destructive,
];
const TRANSFER_EFFECTS: &[AgentEffectKindNative] = &[
    AgentEffectKindNative::SensitiveRead,
    AgentEffectKindNative::StateChange,
    AgentEffectKindNative::ExternalSideEffect,
];
const EXEC_EFFECTS: &[AgentEffectKindNative] = &[
    AgentEffectKindNative::ReadOnly,
    AgentEffectKindNative::SensitiveRead,
    AgentEffectKindNative::StateChange,
    AgentEffectKindNative::Destructive,
    AgentEffectKindNative::ExternalSideEffect,
];

pub const BUILTIN_TOOL_DESCRIPTORS: [AgentToolDescriptorNative; 25] = [
    AgentToolDescriptorNative {
        name: "inspect_host",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: SENSITIVE_READ,
    },
    AgentToolDescriptorNative {
        name: "inspect_service",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: SENSITIVE_READ,
    },
    AgentToolDescriptorNative {
        name: "query_logs",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: SENSITIVE_READ,
    },
    AgentToolDescriptorNative {
        name: "diagnose_endpoint",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: &[AgentEffectKindNative::ExternalSideEffect],
    },
    AgentToolDescriptorNative {
        name: "trash_file",
        target_kinds: &[AgentTargetKindNative::Local],
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: &[AgentEffectKindNative::Destructive],
    },
    AgentToolDescriptorNative {
        name: "exec_command",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::NativeClassifier,
        allowed_effects: EXEC_EFFECTS,
    },
    AgentToolDescriptorNative {
        name: "terminal_execute",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::NativeClassifier,
        allowed_effects: EXEC_EFFECTS,
    },
    AgentToolDescriptorNative {
        name: "probe_http",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::NativeClassifier,
        allowed_effects: &[
            AgentEffectKindNative::ReadOnly,
            AgentEffectKindNative::ExternalSideEffect,
        ],
    },
    AgentToolDescriptorNative {
        name: "read_terminal",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: SENSITIVE_READ,
    },
    AgentToolDescriptorNative {
        name: "write_terminal_input",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: STATE_CHANGE,
    },
    AgentToolDescriptorNative {
        name: "wait_terminal",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: SENSITIVE_READ,
    },
    AgentToolDescriptorNative {
        name: vim::INSPECT,
        target_kinds: REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: SENSITIVE_READ,
    },
    AgentToolDescriptorNative {
        name: vim::INSERT,
        target_kinds: REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: STATE_CHANGE,
    },
    AgentToolDescriptorNative {
        name: vim::SAVE,
        target_kinds: REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: STATE_CHANGE,
    },
    AgentToolDescriptorNative {
        name: vim::CLOSE,
        target_kinds: REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: STATE_CHANGE,
    },
    AgentToolDescriptorNative {
        name: "write_stdin",
        target_kinds: PROCESS,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: STATE_CHANGE,
    },
    AgentToolDescriptorNative {
        name: "wait_process",
        target_kinds: PROCESS,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: READ_ONLY,
    },
    AgentToolDescriptorNative {
        name: "kill_process",
        target_kinds: PROCESS,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: STATE_CHANGE,
    },
    AgentToolDescriptorNative {
        name: "read_file",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: SENSITIVE_READ,
    },
    AgentToolDescriptorNative {
        name: "list_directory",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: READ_ONLY,
    },
    AgentToolDescriptorNative {
        name: "search_text",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: SENSITIVE_READ,
    },
    AgentToolDescriptorNative {
        name: "write_file",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: STATE_CHANGE,
    },
    AgentToolDescriptorNative {
        name: "edit_file",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::Fixed,
        allowed_effects: STATE_CHANGE,
    },
    AgentToolDescriptorNative {
        name: "apply_patch",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::NativeClassifier,
        allowed_effects: PATCH_EFFECTS,
    },
    AgentToolDescriptorNative {
        name: "transfer_file",
        target_kinds: LOCAL_REMOTE,
        effect_mode: AgentToolEffectModeNative::NativeClassifier,
        allowed_effects: TRANSFER_EFFECTS,
    },
];

pub fn find_builtin_tool_native(name: &str) -> Option<&'static AgentToolDescriptorNative> {
    BUILTIN_TOOL_DESCRIPTORS
        .iter()
        .find(|descriptor| descriptor.name == name)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentCapabilityVerificationContextNative<'a> {
    pub request_id: &'a str,
    pub user_session_id: &'a str,
    pub call_id: &'a str,
    pub target_id: &'a str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentCapabilityVerificationFailureNative {
    Unknown,
    InvalidProof,
    Revoked,
    Expired,
}

/// Verifies an opaque capability reference inside the Rust trust boundary.
/// Implementations must never deserialize a `VerifiedAgentCapabilityNative` from
/// the WebView or model output.
pub trait AgentCapabilityVerifierNative: Send + Sync {
    fn verify(
        &self,
        capability_id: &str,
        context: AgentCapabilityVerificationContextNative<'_>,
        now_unix_ms: u64,
    ) -> Result<VerifiedAgentCapabilityNative, AgentCapabilityVerificationFailureNative>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedAgentCapabilityNative {
    capability_id: String,
    request_id: String,
    user_session_id: String,
    allowed_tools: Vec<String>,
    allowed_effects: Vec<AgentEffectKindNative>,
    target_ids: Vec<String>,
    not_before_unix_ms: u64,
    expires_at_unix_ms: u64,
    revoked: bool,
}

impl VerifiedAgentCapabilityNative {
    /// Construction is crate-private so a future native verifier can create
    /// this proof, while Tauri wire input cannot fabricate it.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn from_verified_claims(
        capability_id: String,
        request_id: String,
        user_session_id: String,
        allowed_tools: Vec<String>,
        allowed_effects: Vec<AgentEffectKindNative>,
        target_ids: Vec<String>,
        not_before_unix_ms: u64,
        expires_at_unix_ms: u64,
        revoked: bool,
    ) -> Self {
        Self {
            capability_id,
            request_id,
            user_session_id,
            allowed_tools,
            allowed_effects,
            target_ids,
            not_before_unix_ms,
            expires_at_unix_ms,
            revoked,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentPolicyOutcomeNative {
    Allow,
    Deny,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentPolicyReasonNative {
    Authorized,
    InvalidRequest,
    RequestMismatch,
    UnregisteredTool,
    InvalidArguments,
    InvalidTarget,
    UnclassifiedEffect,
    EffectTargetMismatch,
    ToolEffectMismatch,
    MissingCapability,
    CapabilityIdMismatch,
    CapabilityRequestMismatch,
    CapabilityUserSessionMismatch,
    CapabilityNotYetValid,
    CapabilityExpired,
    CapabilityRevoked,
    CapabilityToolDenied,
    CapabilityEffectDenied,
    CapabilityTargetDenied,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentPolicyDecisionNative {
    pub outcome: AgentPolicyOutcomeNative,
    pub reason: AgentPolicyReasonNative,
}

impl AgentPolicyDecisionNative {
    fn allow() -> Self {
        Self {
            outcome: AgentPolicyOutcomeNative::Allow,
            reason: AgentPolicyReasonNative::Authorized,
        }
    }

    fn deny(reason: AgentPolicyReasonNative) -> Self {
        Self {
            outcome: AgentPolicyOutcomeNative::Deny,
            reason,
        }
    }
}

pub struct AgentPolicyEvaluationNative<'a> {
    pub request: &'a AgentRequestNative,
    pub call: &'a AgentToolCallNative,
    pub assessed_effect: Option<&'a AgentObservedEffectNative>,
    pub capability: Option<&'a VerifiedAgentCapabilityNative>,
    pub now_unix_ms: u64,
}

/// Native policy boundary consumed by the Native runtime. Native provides the strict,
/// fail-closed reference evaluator but does not execute tools.
pub trait AgentPolicyEngineNative: Send + Sync {
    fn evaluate(&self, input: AgentPolicyEvaluationNative<'_>) -> AgentPolicyDecisionNative;
}

#[derive(Debug, Default)]
pub struct NativeContractPolicyEngine;

impl AgentPolicyEngineNative for NativeContractPolicyEngine {
    fn evaluate(&self, input: AgentPolicyEvaluationNative<'_>) -> AgentPolicyDecisionNative {
        let request = input.request;
        let call = input.call;
        if validate_agent_request_native(request).is_err() {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::InvalidRequest);
        }
        if call.request_id != request.request_id
            || !valid_identifier(&call.call_id)
            || !valid_identifier(&call.capability_id)
        {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::RequestMismatch);
        }

        let Some(descriptor) = find_builtin_tool_native(&call.tool_name) else {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::UnregisteredTool);
        };
        if !target_shape_is_valid(&call.target)
            || !request.targets.iter().any(|target| target == &call.target)
            || !process_owner_is_registered(request, &call.target)
            || !descriptor.target_kinds.contains(&call.target.kind())
        {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::InvalidTarget);
        }
        if validate_tool_arguments_native(&call.tool_name, &call.arguments).is_err() {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::InvalidArguments);
        }

        let Some(effect) = input.assessed_effect else {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::UnclassifiedEffect);
        };
        if effect.target_id != call.target.target_id() {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::EffectTargetMismatch);
        }
        if !descriptor.allowed_effects.contains(&effect.kind) {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::ToolEffectMismatch);
        }
        if effect.summary.trim().is_empty()
            || effect.summary.len() > 2_048
            || effect.paths.len() > 128
            || effect.paths.iter().any(|path| validate_path(path).is_err())
        {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::ToolEffectMismatch);
        }

        let Some(capability) = input.capability else {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::MissingCapability);
        };
        if capability.capability_id != call.capability_id {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::CapabilityIdMismatch);
        }
        if capability.request_id != request.request_id {
            return AgentPolicyDecisionNative::deny(
                AgentPolicyReasonNative::CapabilityRequestMismatch,
            );
        }
        if capability.user_session_id != request.user_session_id {
            return AgentPolicyDecisionNative::deny(
                AgentPolicyReasonNative::CapabilityUserSessionMismatch,
            );
        }
        if capability.revoked {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::CapabilityRevoked);
        }
        if input.now_unix_ms < capability.not_before_unix_ms {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::CapabilityNotYetValid);
        }
        if input.now_unix_ms >= capability.expires_at_unix_ms {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::CapabilityExpired);
        }
        if !capability
            .allowed_tools
            .iter()
            .any(|name| name == &call.tool_name)
        {
            return AgentPolicyDecisionNative::deny(AgentPolicyReasonNative::CapabilityToolDenied);
        }
        if !capability.allowed_effects.contains(&effect.kind) {
            return AgentPolicyDecisionNative::deny(
                AgentPolicyReasonNative::CapabilityEffectDenied,
            );
        }
        if !capability
            .target_ids
            .iter()
            .any(|target_id| target_id == call.target.target_id())
        {
            return AgentPolicyDecisionNative::deny(
                AgentPolicyReasonNative::CapabilityTargetDenied,
            );
        }
        AgentPolicyDecisionNative::allow()
    }
}

pub fn validate_agent_request_native(
    request: &AgentRequestNative,
) -> Result<(), AgentPolicyReasonNative> {
    if request.contract_version != NATIVE_TOOL_CONTRACT_VERSION
        || !valid_identifier(&request.request_id)
        || !valid_identifier(&request.user_session_id)
        || !valid_identifier(&request.task_id)
        || request.goal.trim().is_empty()
        || request.goal.len() > 16_384
        || request.success_criteria.is_empty()
        || request.success_criteria.len() > 64
        || request
            .success_criteria
            .iter()
            .any(|criterion| criterion.trim().is_empty() || criterion.len() > 2_048)
        || !targets_are_valid_and_unique(&request.targets)
        || !request_targets_are_coherent(request)
    {
        Err(AgentPolicyReasonNative::InvalidRequest)
    } else {
        Ok(())
    }
}

fn decode_arguments<T: DeserializeOwned>(value: &serde_json::Value) -> Result<T, String> {
    serde_json::from_value(value.clone()).map_err(|error| error.to_string())
}

const WRITE_FILE_PRECONDITION_ERROR: &str = "write_file precondition is optional for new files (defaults to {\"mustNotExist\":true}); when provided it must be exactly {\"mustNotExist\":true} for a new file or {\"sha256\":\"<64 lowercase hex characters>\"} for an existing file with no extra fields. No file was changed. Do not retry unchanged arguments.";

pub(crate) fn decode_write_file_arguments_native(
    arguments: &serde_json::Value,
) -> Result<WriteFileArgumentsNative, String> {
    let mut normalized = arguments.clone();
    match arguments.get("precondition") {
        None | Some(serde_json::Value::Null) => {
            if let Some(obj) = normalized.as_object_mut() {
                obj.remove("precondition");
            }
        }
        Some(value) => {
            let precondition = value.as_object().ok_or(WRITE_FILE_PRECONDITION_ERROR)?;
            if precondition.len() == 1 {
                if let Some(raw) = precondition
                    .get("mustNotExist")
                    .and_then(serde_json::Value::as_str)
                {
                    if raw == "true" {
                        if let Some(obj) = normalized.as_object_mut() {
                            obj.insert(
                                "precondition".into(),
                                serde_json::json!({ "mustNotExist": true }),
                            );
                        }
                    } else {
                        return Err(format!(
                            "precondition.mustNotExist has type string; expected JSON boolean true (without quotes) or omit precondition for a new file. {WRITE_FILE_PRECONDITION_ERROR}"
                        ));
                    }
                } else if precondition.get("mustNotExist") == Some(&serde_json::Value::Bool(true))
                    || precondition
                        .get("sha256")
                        .and_then(serde_json::Value::as_str)
                        .is_some()
                {
                    // Explicit creation or digest precondition.
                } else {
                    return Err(WRITE_FILE_PRECONDITION_ERROR.into());
                }
            } else {
                return Err(WRITE_FILE_PRECONDITION_ERROR.into());
            }
        }
    }
    decode_arguments::<WriteFileArgumentsNative>(&normalized)
        .map_err(|error| format!("invalid write_file arguments: {error}"))
}

pub(crate) fn validate_visible_command_input(command: &str) -> Result<(), String> {
    if command.trim().is_empty()
        || command.len() > 8192
        || command
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        if command.len() > 8192 {
            return Err(format!(
                "terminal_execute schema rejected command: {} UTF-8 bytes exceeds the 8192-byte maximum",
                command.len()
            ));
        }
        return Err("invalid terminal_execute arguments".into());
    }
    Ok(())
}

pub fn validate_tool_arguments_native(
    tool_name: &str,
    arguments: &serde_json::Value,
) -> Result<(), String> {
    match tool_name {
        "exec_command" => {
            let value = decode_arguments::<ExecCommandArgumentsNative>(arguments)?;
            if value.command.trim().is_empty()
                || value.command.len() > 8192
                || value
                    .command
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
                || value.explanation.trim().is_empty()
                || value.explanation.len() > 2_048
                || value
                    .timeout_ms
                    .map(|timeout| timeout == 0 || timeout > 3_600_000)
                    .unwrap_or(false)
            {
                return Err("invalid exec_command arguments".into());
            }
            if let Some(cwd) = value.cwd.as_deref() {
                validate_path(cwd)?;
            }
            if value.elevated == Some(true)
                && (value.background == Some(true) || value.cwd.is_some())
            {
                return Err("secure sudo requires foreground execution in the remote account default directory".into());
            }
            if value.sudo_operation.is_some() != (value.elevated == Some(true)) {
                return Err("secure sudo requires a configured operation grant".into());
            }
        }
        "terminal_execute" => {
            let value = decode_arguments::<TerminalExecuteArgumentsNative>(arguments)?;
            validate_visible_command_input(&value.command)?;
            if value.explanation.trim().is_empty()
                || value.explanation.len() > 2_048
                || value.background && value.handoff_to_user
                || value
                    .timeout_ms
                    .map(|timeout| timeout == 0 || timeout > 3_600_000)
                    .unwrap_or(false)
            {
                return Err("invalid terminal_execute arguments".into());
            }
        }
        "inspect_host" | "inspect_service" | "query_logs" | "diagnose_endpoint" => {
            super::validate_diagnostic_arguments(tool_name, arguments)?;
        }
        "probe_http" => {
            let value = decode_arguments::<ProbeHttpArgumentsNative>(arguments)?;
            if value.port == 0
                || value.path.is_empty()
                || value.path.len() > 4_096
                || !value.path.starts_with('/')
                || value.path.chars().any(char::is_control)
                || value.body.as_ref().is_some_and(|body| body.len() > 65_536)
                || value.content_type.as_ref().is_some_and(|content_type| {
                    content_type.is_empty()
                        || content_type.len() > 256
                        || !content_type.is_ascii()
                        || content_type.chars().any(char::is_control)
                })
                || value
                    .timeout_ms
                    .is_some_and(|timeout| timeout == 0 || timeout > 30_000)
                || value
                    .max_bytes
                    .is_some_and(|limit| limit == 0 || limit > 131_072)
            {
                return Err("invalid probe_http arguments".into());
            }
            let url = url::Url::parse(&format!("http://127.0.0.1:{}{}", value.port, value.path))
                .map_err(|_| "invalid probe_http path".to_string())?;
            if url.host_str() != Some("127.0.0.1")
                || url.port_or_known_default() != Some(value.port)
                || url.fragment().is_some()
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return Err("invalid probe_http path".into());
            }
        }
        "read_terminal" | vim::INSPECT => {
            decode_arguments::<ReadTerminalArgumentsNative>(arguments)?;
        }
        vim::INSERT => {
            let insert = decode_arguments::<InsertArguments>(arguments)?;
            if !vim::valid_id(&insert.snapshot_id)
                || !vim::valid_path(&insert.path)
                || insert.text.is_empty()
                || insert.text.len() > vim::MAX_TEXT_BYTES
                || insert
                    .text
                    .chars()
                    .any(|ch| ch.is_control() && ch != '\n' && ch != '\t')
            {
                return Err("Invalid Vim buffer insertion arguments".into());
            }
        }
        vim::SAVE | vim::CLOSE => {
            let target = decode_arguments::<EditorTarget>(arguments)?;
            if !vim::valid_id(&target.snapshot_id) || !vim::valid_path(&target.path) {
                return Err("Invalid Vim editor target arguments".into());
            }
        }
        "write_terminal_input" => {
            let value = decode_arguments::<WriteTerminalInputArgumentsNative>(arguments)?;
            let valid = match value.input_kind {
                TerminalInteractiveInputKindNative::Text => {
                    value.text.as_deref().is_some_and(|text| {
                        !text.is_empty()
                            && text.len() <= 8_192
                            && !text.chars().any(char::is_control)
                    }) && value.key.is_none()
                }
                TerminalInteractiveInputKindNative::Paste => {
                    value.text.as_deref().is_some_and(|text| {
                        !text.is_empty()
                            && text.len() <= 65_536
                            && !text
                                .chars()
                                .any(|character| matches!(character, '\0' | '\u{1b}'))
                    }) && value.key.is_none()
                }
                TerminalInteractiveInputKindNative::Key => {
                    value.text.is_none() && value.key.is_some()
                }
                TerminalInteractiveInputKindNative::Interrupt => {
                    value.text.is_none() && value.key.is_none()
                }
            };
            if !valid {
                return Err("invalid write_terminal_input arguments".into());
            }
        }
        "wait_terminal" => {
            let value = decode_arguments::<WaitTerminalArgumentsNative>(arguments)?;
            let has_condition = value.after_screen_version.is_some()
                || value.after_output_sequence.is_some()
                || value.after_lifecycle_sequence.is_some()
                || value.text.is_some()
                || value.idle_ms.is_some();
            if !has_condition
                || value.text.as_deref().is_some_and(|text| {
                    text.is_empty() || text.len() > 1_024 || text.chars().any(char::is_control)
                })
                || value.idle_ms.is_some_and(|idle| idle == 0 || idle > 60_000)
                || value
                    .timeout_ms
                    .is_some_and(|timeout| timeout == 0 || timeout > 60_000)
            {
                return Err("invalid wait_terminal bounds".into());
            }
        }
        "write_stdin" => {
            let value = decode_arguments::<WriteStdinArgumentsNative>(arguments)?;
            if value.input.len() > 65536 {
                return Err("write_stdin input exceeds the contract limit".into());
            }
        }
        "wait_process" => {
            let value = decode_arguments::<WaitProcessArgumentsNative>(arguments)?;
            if value
                .timeout_ms
                .map(|timeout| timeout > 3_600_000)
                .unwrap_or(false)
                || value
                    .max_output_bytes
                    .map(|limit| limit == 0 || limit > 1_048_576)
                    .unwrap_or(false)
            {
                return Err("invalid wait_process bounds".into());
            }
        }
        "kill_process" => {
            let value = decode_arguments::<KillProcessArgumentsNative>(arguments)?;
            if value
                .timeout_ms
                .map(|timeout| timeout == 0 || timeout > 60_000)
                .unwrap_or(false)
            {
                return Err("invalid kill_process timeout".into());
            }
        }
        "read_file" => {
            let value = decode_arguments::<ReadFileArgumentsNative>(arguments)?;
            validate_path(&value.path)?;
            if value
                .max_bytes
                .map(|limit| limit == 0 || limit > 1_048_576)
                .unwrap_or(false)
            {
                return Err("invalid read_file byte limit".into());
            }
            let has_line_range = value.start_line.is_some() || value.end_line.is_some();
            if has_line_range && value.offset.is_some() {
                return Err(
                    "read_file cannot combine startLine/endLine with byte offset; use one mode"
                        .into(),
                );
            }
            if (has_line_range || value.line_numbers == Some(true))
                && value.encoding != super::FileEncodingNative::Utf8
            {
                return Err(
                    "read_file startLine, endLine, and lineNumbers require utf8 encoding".into(),
                );
            }
            if value.start_line.is_some_and(|line| line == 0)
                || value.end_line.is_some_and(|line| line == 0)
            {
                return Err(
                    "read_file startLine and endLine are 1-indexed positive integers".into(),
                );
            }
            if let (Some(start), Some(end)) = (value.start_line, value.end_line) {
                if end < start {
                    return Err(
                        "read_file endLine must be greater than or equal to startLine".into(),
                    );
                }
            }
            if let Some(digest) = value.expected_sha256 {
                validate_sha256(&digest)?;
            }
        }
        "list_directory" => {
            let value = decode_arguments::<ListDirectoryArgumentsNative>(arguments)?;
            validate_path(&value.path)?;
            if value
                .page_size
                .map(|size| size == 0 || size > 1_000)
                .unwrap_or(false)
                || value
                    .cursor
                    .as_deref()
                    .map(|cursor| cursor.is_empty() || cursor.len() > 1_024)
                    .unwrap_or(false)
            {
                return Err("invalid list_directory pagination".into());
            }
        }
        "search_text" => {
            let value = decode_arguments::<SearchTextArgumentsNative>(arguments)?;
            validate_path(&value.path)?;
            if value.query.is_empty()
                || value.query.len() > 4_096
                || value.globs.len() > 64
                || value
                    .globs
                    .iter()
                    .any(|glob| glob.is_empty() || glob.len() > 512)
                || value
                    .globs
                    .iter()
                    .enumerate()
                    .any(|(index, glob)| value.globs[..index].iter().any(|seen| seen == glob))
                || value.context_lines.is_some_and(|lines| lines > 5)
                || value
                    .max_results
                    .map(|limit| limit == 0 || limit > 1_000)
                    .unwrap_or(false)
                || value
                    .cursor
                    .as_deref()
                    .map(|cursor| cursor.is_empty() || cursor.len() > 1_024)
                    .unwrap_or(false)
            {
                return Err("invalid search_text arguments".into());
            }
        }
        "trash_file" => {
            let value: TrashFileArgumentsNative = decode_arguments(arguments)?;
            validate_path(&value.path)?;
            validate_sha256(&value.expected_sha256)?;
        }
        "write_file" => {
            let value = decode_write_file_arguments_native(arguments)?;
            validate_path(&value.path)?;
            validate_file_text_native(
                "write_file",
                "content",
                &value.content,
                MAX_WRITE_FILE_CONTENT_BYTES,
            )?;
            match value.precondition {
                WriteFilePreconditionNative::MustNotExist(precondition)
                    if precondition.must_not_exist => {}
                WriteFilePreconditionNative::MatchSha256(precondition) => {
                    validate_sha256(&precondition.sha256)?;
                }
                WriteFilePreconditionNative::MustNotExist(_) => {
                    return Err("write_file mustNotExist precondition must be true".into());
                }
            }
        }
        "edit_file" => {
            let value = decode_arguments::<EditFileArgumentsNative>(arguments)?;
            validate_path(&value.path)?;
            validate_sha256(&value.precondition.sha256)?;
            let edits = value.normalized_edits()?;
            let mut total_bytes = 0usize;
            for (index, item) in edits.iter().enumerate() {
                if item.old_string.is_empty() || item.old_string == item.new_string {
                    return Err(format!(
                        "edit_file requires distinct UTF-8 strings up to 32 KiB and a nonempty oldString (edit #{})",
                        index + 1
                    ));
                }
                for (field, text) in [
                    ("oldString", &item.old_string),
                    ("newString", &item.new_string),
                ] {
                    validate_file_text_native(
                        "edit_file",
                        field,
                        text,
                        super::MAX_EDIT_FILE_CONTENT_BYTES,
                    )?;
                    total_bytes = total_bytes.saturating_add(text.len());
                }
            }
            if total_bytes > super::MAX_EDIT_FILE_CONTENT_BYTES * 2 {
                return Err(
                    "edit_file total replacement payload exceeds the 64 KiB batch limit".into(),
                );
            }
        }
        "apply_patch" => {
            let value = decode_arguments::<ApplyPatchArgumentsNative>(arguments)?;
            if value.patch.is_empty()
                || value.patch.len() > 1_048_576
                || value.preconditions.len() != 1
            {
                return Err(
                    "apply_patch requires a patch and exactly one file precondition".into(),
                );
            }
            for precondition in value.preconditions {
                validate_path(&precondition.path)?;
                validate_sha256(&precondition.sha256)?;
            }
        }
        "transfer_file" => {
            let value = decode_arguments::<TransferFileArgumentsNative>(arguments)?;
            validate_path(&value.source_path)?;
            validate_path(&value.destination_path)?;
            if let Some(digest) = value.expected_sha256 {
                validate_sha256(&digest)?;
            }
            if let Some(digest) = value.destination_sha256 {
                validate_sha256(&digest)?;
            }
            if value
                .max_bytes
                .map(|limit| limit == 0 || limit > 268_435_456)
                .unwrap_or(false)
            {
                return Err("invalid transfer_file byte limit".into());
            }
        }
        _ => return Err("unregistered tool".into()),
    }
    Ok(())
}

fn valid_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    value.len() <= 128
        && first.is_ascii_alphanumeric()
        && chars.all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | ':' | '-')
        })
}

fn validate_path(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 4096 || value.chars().any(char::is_control) {
        Err("invalid path".into())
    } else {
        Ok(())
    }
}

fn validate_sha256(value: &str) -> Result<(), String> {
    if value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("invalid sha256".into())
    }
}

pub(crate) fn validate_file_text_native(
    tool: &str,
    field: &str,
    value: &str,
    limit: usize,
) -> Result<(), String> {
    if value.len() > limit {
        return Err(format!("{tool} content_too_large: {field} has {} UTF-8 bytes; maximum is {limit}. No file was changed. Do not retry the same content; use smaller write_file sections for a new file, then read_file plus apply_patch or edit_file increments. Keep the current digest and complete all sections.", value.len()));
    }
    if let Some((offset, character)) = value
        .char_indices()
        .find(|(_, c)| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err(format!("{tool} invalid_control_character: {field} contains U+{:04X} at UTF-8 byte offset {offset}. No file was changed. Remove that control character; newlines and tabs are allowed.", character as u32));
    }
    Ok(())
}

fn target_shape_is_valid(target: &AgentToolTargetNative) -> bool {
    if !valid_identifier(target.target_id()) {
        return false;
    }
    match target {
        AgentToolTargetNative::Local {
            session_id, cwd, ..
        } => {
            valid_identifier(session_id)
                && cwd
                    .as_deref()
                    .map(|path| validate_path(path).is_ok())
                    .unwrap_or(true)
        }
        AgentToolTargetNative::Remote {
            session_id,
            profile_id,
            host,
            port,
            username,
            root_path,
            local_root,
            ..
        } => {
            valid_identifier(session_id)
                && profile_id.as_deref().map(valid_identifier).unwrap_or(true)
                && !host.trim().is_empty()
                && host.len() <= 255
                && *port > 0
                && !username.trim().is_empty()
                && username.len() <= 255
                && root_path
                    .as_deref()
                    .map(|path| validate_path(path).is_ok())
                    .unwrap_or(true)
                && local_root
                    .as_deref()
                    .map(|path| validate_path(path).is_ok())
                    .unwrap_or(true)
        }
        AgentToolTargetNative::Process {
            owner_target_id,
            process_handle,
            ..
        } => valid_identifier(owner_target_id) && valid_identifier(process_handle),
    }
}

fn targets_are_valid_and_unique(targets: &[AgentToolTargetNative]) -> bool {
    if targets.is_empty() || targets.len() > 128 {
        return false;
    }
    targets.iter().enumerate().all(|(index, target)| {
        target_shape_is_valid(target)
            && targets[..index]
                .iter()
                .all(|seen| seen.target_id() != target.target_id())
    })
}

fn process_owner_is_registered(
    request: &AgentRequestNative,
    target: &AgentToolTargetNative,
) -> bool {
    match target {
        AgentToolTargetNative::Process {
            owner_target_id, ..
        } => request.targets.iter().any(|candidate| {
            candidate.target_id() == owner_target_id
                && matches!(
                    candidate,
                    AgentToolTargetNative::Local { .. } | AgentToolTargetNative::Remote { .. }
                )
        }),
        _ => true,
    }
}

fn request_targets_are_coherent(request: &AgentRequestNative) -> bool {
    request.targets.iter().all(|target| match target {
        AgentToolTargetNative::Process { .. } => process_owner_is_registered(request, target),
        _ => true,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn visible_source_byte_limit_reports_exact_utf8_size_without_source_disclosure() {
        let accepted = format!("#{}", "a".repeat(8_191));
        assert!(super::validate_visible_command_input(&accepted).is_ok());
        for source in [format!("#{}", "a".repeat(8_192)), "界".repeat(2_731)] {
            let error = super::validate_visible_command_input(&source).unwrap_err();
            assert!(error.contains("8193 UTF-8 bytes exceeds the 8192-byte maximum"));
            assert!(!error.contains(&source));
        }
    }

    #[test]
    fn visible_source_byte_diagnostic_preserves_every_existing_acceptance_condition() {
        let sources = [
            "".to_string(),
            " \t\r\n".to_string(),
            "中文 e\u{301} 👩🏽‍💻 !\t\r\n".to_string(),
            "#".repeat(8_192),
            "#".repeat(8_193),
            "x\0y".to_string(),
            "x\u{1b}y".to_string(),
            "x\u{85}y".to_string(),
        ];
        for source in sources {
            let expected = !source.trim().is_empty()
                && source.len() <= 8_192
                && !source
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'));
            let original = source.clone();
            assert_eq!(
                super::validate_visible_command_input(&source).is_ok(),
                expected
            );
            assert_eq!(source, original);
        }
    }

    #[test]
    fn visible_source_forbidden_controls_still_use_the_generic_rejection() {
        for control in (0_u32..=159)
            .filter_map(char::from_u32)
            .filter(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
        {
            assert_eq!(
                super::validate_visible_command_input(&format!("x{control}y")).unwrap_err(),
                "invalid terminal_execute arguments"
            );
        }
    }

    use super::*;
    use serde_json::json;

    #[test]
    fn http_probe_arguments_cannot_select_a_host_or_escape_bounds() {
        assert!(validate_tool_arguments_native(
            "probe_http",
            &json!({
                "method": "get",
                "port": 18765,
                "path": "/index.html?detail=1",
                "timeoutMs": 2_000,
                "maxBytes": 65_536
            }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "probe_http",
            &json!({ "method": "head", "port": 80, "path": "/health" }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "probe_http",
            &json!({
                "method": "get",
                "port": 18765,
                "path": "/search",
                "body": "query",
                "contentType": "text/plain"
            }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "probe_http",
            &json!({
                "method": "post",
                "port": 18765,
                "path": "/api",
                "body": "{\"title\":\"test\"}",
                "contentType": "application/json"
            }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "probe_http",
            &json!({ "method": "delete", "port": 18765, "path": "/api/2" }),
        )
        .is_ok());
        for arguments in [
            json!({ "method": "get", "port": 0, "path": "/" }),
            json!({ "method": "post", "port": 18765, "path": "/", "contentType": "text/plain\r\nX-Leak: yes" }),
            json!({ "method": "get", "port": 18765, "path": "https://example.test/" }),
            json!({ "method": "get", "port": 18765, "path": "/ok#fragment" }),
            json!({ "method": "get", "port": 18765, "path": "/ok\r\nHost: example.test" }),
            json!({ "method": "get", "port": 18765, "path": "/", "maxBytes": 131_073 }),
            json!({ "method": "get", "port": 18765, "path": "/", "host": "example.test" }),
        ] {
            assert!(
                validate_tool_arguments_native("probe_http", &arguments).is_err(),
                "unexpectedly accepted {arguments}"
            );
        }
    }

    #[test]
    fn write_file_arguments_require_an_exact_creation_or_digest_precondition() {
        assert!(validate_tool_arguments_native(
            "write_file",
            &json!({
                "path": "page.html",
                "content": "",
                "precondition": { "mustNotExist": true }
            }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "write_file",
            &json!({
                "path": "page.html",
                "content": "x".repeat(MAX_WRITE_FILE_CONTENT_BYTES),
                "precondition": { "mustNotExist": true }
            }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "write_file",
            &json!({
                "path": "page.html",
                "content": "replacement",
                "precondition": { "sha256": "0".repeat(64) }
            }),
        )
        .is_ok());
        for arguments in [
            json!({
                "path": "page.html",
                "content": "content",
                "precondition": { "mustNotExist": false }
            }),
            json!({
                "path": "page.html",
                "content": "content",
                "precondition": { "sha256": "invalid" }
            }),
            json!({
                "path": "page.html",
                "content": "content",
                "precondition": { "mustNotExist": true, "sha256": "0".repeat(64) }
            }),
            json!({
                "path": "page.html",
                "content": "x".repeat(MAX_WRITE_FILE_CONTENT_BYTES + 1),
                "precondition": { "mustNotExist": true }
            }),
            json!({
                "path": "page.html",
                "content": "text\u{0001}",
                "precondition": { "mustNotExist": true }
            }),
        ] {
            assert!(
                validate_tool_arguments_native("write_file", &arguments).is_err(),
                "unexpectedly accepted {arguments}"
            );
        }
    }

    #[test]
    fn write_file_precondition_defaults_safely_and_rejects_malformed_forms_without_file_content() {
        for arguments in [
            json!({ "path": "page.html", "content": "private file content" }),
            json!({ "path": "page.html", "content": "private file content", "precondition": null }),
            json!({ "path": "page.html", "content": "private file content", "precondition": { "mustNotExist": "true" } }),
        ] {
            let decoded = decode_write_file_arguments_native(&arguments).unwrap();
            assert_eq!(
                decoded.precondition,
                WriteFilePreconditionNative::MustNotExist(
                    crate::agent_runtime::WriteFileAbsentPreconditionNative {
                        must_not_exist: true
                    }
                )
            );
            assert!(validate_tool_arguments_native("write_file", &arguments).is_ok());
        }
        for precondition in [
            json!({}),
            json!({ "must_not_exist": true }),
            json!({ "mustNotExist": false }),
            json!({ "mustNotExist": true, "sha256": null }),
            json!({ "sha256": null }),
            json!(123),
            json!([]),
        ] {
            let arguments = json!({
                "path": "page.html",
                "content": "private file content",
                "precondition": precondition,
            });
            let error = validate_tool_arguments_native("write_file", &arguments).unwrap_err();
            assert_eq!(error, WRITE_FILE_PRECONDITION_ERROR);
            assert!(!error.contains("private file content"));
        }
        for value in ["false", "private file content"] {
            let error = validate_tool_arguments_native(
                "write_file",
                &json!({ "path": "page.html", "content": "private file content", "precondition": { "mustNotExist": value } }),
            ).unwrap_err();
            assert!(error.contains("expected JSON boolean true (without quotes)"));
            assert!(error.contains(WRITE_FILE_PRECONDITION_ERROR));
            assert!(!error.contains("private file content"));
        }
    }

    #[test]
    fn file_validation_reports_utf8_bytes_and_control_character_separately() {
        let error = validate_tool_arguments_native("write_file", &json!({"path":"index.html", "content":"界".repeat(43691), "precondition":{"mustNotExist":true}})).unwrap_err();
        assert!(error.contains("content_too_large"));
        assert!(error.contains("131073 UTF-8 bytes"));
        assert!(error.contains("131072"));
        assert!(error.contains("No file was changed"));
        assert!(error.contains("apply_patch"));
        let error = validate_tool_arguments_native("write_file", &json!({"path":"index.html", "content":"界\u{001b}", "precondition":{"mustNotExist":true}})).unwrap_err();
        assert!(error.contains("invalid_control_character"));
        assert!(error.contains("U+001B"));
        assert!(error.contains("byte offset 3"));
        assert!(validate_tool_arguments_native("edit_file", &json!({"path":"index.html", "oldString":"x", "newString":"x".repeat(32769), "precondition":{"sha256":"0".repeat(64)}})).unwrap_err().contains("32768"));
    }

    #[test]
    fn multiline_and_tabs_are_valid_but_other_controls_stay_rejected() {
        for command in ["pwd\nls", "cat <<'EOF'\ntext\nEOF", "printf\tvalue"] {
            assert!(validate_tool_arguments_native(
                "exec_command",
                &json!({"command":command,"explanation":"inspect", "channel":"direct"})
            )
            .is_ok());
            assert!(validate_tool_arguments_native(
                "terminal_execute",
                &json!({"command":command,"explanation":"inspect"})
            )
            .is_ok());
        }
        for command in [" \n\t", "pwd\u{0000}", "pwd\u{001b}", "pwd\u{0085}"] {
            assert!(validate_tool_arguments_native(
                "exec_command",
                &json!({"command":command,"explanation":"inspect", "channel":"direct"})
            )
            .is_err());
        }
    }

    #[test]
    fn interactive_terminal_arguments_are_bounded_and_shape_checked() {
        assert!(validate_tool_arguments_native("read_terminal", &json!({})).is_ok());
        assert!(validate_tool_arguments_native(
            "write_terminal_input",
            &json!({ "inputKind": "text", "text": "continue" }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "write_terminal_input",
            &json!({ "inputKind": "key", "key": "enter" }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "write_terminal_input",
            &json!({ "inputKind": "paste", "text": "bad\u{1b}[31m" }),
        )
        .is_err());
        assert!(validate_tool_arguments_native(
            "write_terminal_input",
            &json!({ "inputKind": "interrupt", "text": "unexpected" }),
        )
        .is_err());
        assert!(validate_tool_arguments_native("wait_terminal", &json!({})).is_err());
        assert!(validate_tool_arguments_native(
            "wait_terminal",
            &json!({ "afterScreenVersion": 4, "timeoutMs": 1000 }),
        )
        .is_ok());
    }

    #[test]
    fn ergonomic_defaults_and_case_normalization_apply_without_relaxing_bounds() {
        let upper_sha = "A".repeat(64);
        assert!(validate_tool_arguments_native("read_file", &json!({ "path": "a.txt" })).is_ok());
        assert!(validate_tool_arguments_native(
            "read_file",
            &json!({ "path": "a.txt", "expectedSha256": upper_sha }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "search_text",
            &json!({ "path": ".", "query": "needle" }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "transfer_file",
            &json!({
                "direction": "upload",
                "sourcePath": "a.txt",
                "destinationPath": "b.txt",
                "expectedSha256": upper_sha
            }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native("kill_process", &json!({})).is_ok());
        assert!(validate_tool_arguments_native(
            "probe_http",
            &json!({ "port": 8080, "path": "/health" }),
        )
        .is_ok());
        for method in ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] {
            assert!(validate_tool_arguments_native(
                "probe_http",
                &json!({ "method": method, "port": 8080, "path": "/health" }),
            )
            .is_ok());
        }
        assert!(validate_tool_arguments_native(
            "edit_file",
            &json!({
                "path": "a.txt",
                "oldString": "a",
                "newString": "b",
                "precondition": { "sha256": upper_sha }
            }),
        )
        .is_ok());
        assert!(validate_tool_arguments_native(
            "trash_file",
            &json!({ "path": "a.txt", "expectedSha256": upper_sha }),
        )
        .is_ok());
    }
}
