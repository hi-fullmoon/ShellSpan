//! App Control Plane (Phase 1): session-runtime synthetic tools for redacted
//! workspace inspection, root-only UI navigation, and secret-free form draft
//! proposals.
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Emitter, Manager};
use uuid::Uuid;

use super::{
    AgentCapabilityScope, AgentExecutionSurface, AgentInboxLane, AgentSessionEffect,
    AgentSessionEvent, AgentSessionEventPayload, AgentSessionListRequest,
    AgentSessionPermissionMode, AgentSessionRenameInput, AgentSessionStore, AgentSessionTarget,
    CreateAgentSessionRequest,
};

pub(crate) const APP_INSPECT_TOOL: &str = "app_inspect";
pub(crate) const APP_NAVIGATE_TOOL: &str = "app_navigate";
pub(crate) const APP_PROPOSE_ACTION_TOOL: &str = "app_propose_action";
pub(crate) const APP_CONFIGURE_AI_TOOL: &str = "app_configure_ai";
pub(crate) const APP_TERMINAL_TOOL: &str = "app_terminal";
pub(crate) const APP_SESSION_TOOL: &str = "app_session";

pub(crate) const MAX_APP_SESSIONS_PER_TURN: usize = 3;
const MAX_WATCHED_SESSIONS: usize = 10;
const DEFAULT_WAIT_TIMEOUT_MS: u64 = 30_000;
const MIN_WAIT_TIMEOUT_MS: u64 = 1_000;
const MAX_WAIT_TIMEOUT_MS: u64 = 300_000;
const DEFAULT_READ_RESULT_BYTES: usize = 8_192;
const MIN_READ_RESULT_BYTES: usize = 256;
const MAX_READ_RESULT_BYTES: usize = 16_384;
const MAX_MODIFIED_FILES_SUMMARY: usize = 32;
const MAX_INSPECT_LIMIT: usize = 50;
const DEFAULT_INSPECT_LIMIT: usize = 20;
const MAX_PATH_BYTES: usize = 1024;
const MAX_SUMMARY_BYTES: usize = 512;
const MAX_NOTES_BYTES: usize = 256;
const MAX_PROMPT_BYTES: usize = 8192;
const MAX_TITLE_BYTES: usize = 120;
const MAX_TAGS: usize = 16;
const MAX_DRAFT_MODELS: usize = 32;
const ALLOWED_AI_PROVIDER_PRESETS: &[&str] = &[
    "ollama",
    "openai",
    "anthropic",
    "deepseek",
    "minimax",
    "kimi",
    "qwen",
    "glm",
    "volcengine",
    "openrouter",
    "custom",
];
const ALLOWED_CATALOG_OVERRIDE_PROFILES: &[&str] = &[
    "ollama",
    "openai",
    "anthropic",
    "deepseek",
    "minimax",
    "kimi",
    "qwen",
    "glm",
    "volcengine",
];

pub(crate) fn is_app_control_tool(name: &str) -> bool {
    matches!(
        name,
        APP_INSPECT_TOOL
            | APP_NAVIGATE_TOOL
            | APP_PROPOSE_ACTION_TOOL
            | APP_CONFIGURE_AI_TOOL
            | APP_TERMINAL_TOOL
            | APP_SESSION_TOOL
    )
}

pub(crate) fn is_root_only_app_tool(name: &str) -> bool {
    matches!(
        name,
        APP_NAVIGATE_TOOL
            | APP_PROPOSE_ACTION_TOOL
            | APP_CONFIGURE_AI_TOOL
            | APP_TERMINAL_TOOL
            | APP_SESSION_TOOL
    )
}

pub(crate) fn inspect_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["resource"],
        "properties": {
            "resource": {
                "type": "string",
                "enum": ["profiles", "terminals", "portForwards", "sessions", "aiProviders"]
            },
            "query": { "type": "string" },
            "limit": {
                "type": "integer",
                "minimum": 1,
                "maximum": MAX_INSPECT_LIMIT,
                "default": DEFAULT_INSPECT_LIMIT
            }
        }
    })
}

pub(crate) fn navigate_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["target"],
        "properties": {
            "target": {
                "type": "string",
                "enum": ["section", "workbenchTab", "settings", "terminal", "sftpPath", "hostTool", "agentSession"],
                "description": "Navigation destination kind. Each target requires its corresponding target-specific field(s)."
            },
            "section": {
                "type": "string",
                "enum": ["workbench", "terminal", "sftp"],
                "description": "Required when target='section'."
            },
            "workbenchTab": {
                "type": "string",
                "enum": ["connections", "portForwards", "knownHosts", "keychain", "monitor", "logs"],
                "description": "Required when target='workbenchTab'; optional sub-tab when target='section' and section='workbench'."
            },
            "settingsSection": {
                "type": "string",
                "enum": ["appearance", "general", "notifications", "terminal", "sftp", "ai", "storage", "shortcuts", "experimental", "feedback"],
                "description": "Optional when target='settings' (defaults to 'general')."
            },
            "terminalSessionId": {
                "type": "string",
                "description": "Required when target='terminal'."
            },
            "profileId": {
                "type": "string",
                "description": "Required when target='sftpPath' or target='hostTool'."
            },
            "path": {
                "type": "string",
                "description": "Required when target='sftpPath'."
            },
            "hostTool": {
                "type": "string",
                "enum": ["overview", "portForward", "agentSecurity"],
                "description": "Required when target='hostTool'."
            },
            "agentSessionId": {
                "type": "string",
                "description": "Required when target='agentSession'."
            }
        }
    })
}

pub(crate) fn propose_action_schema() -> Value {
    let ai_models_schema = json!({
        "type": "array",
        "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["id"],
            "properties": {
                "id": { "type": "string" },
                "displayName": { "type": "string" },
                "contextWindow": { "type": "integer" },
                "maxOutputTokens": { "type": "integer" },
                "requestOutputTokens": { "type": "integer" }
            }
        }
    });
    let connection_branch = json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["host"],
        "properties": {
            "name": { "type": "string" },
            "host": { "type": "string" },
            "port": { "type": "integer" },
            "username": { "type": "string" },
            "group": { "type": "string" },
            "tags": { "type": "array", "items": { "type": "string" } },
            "notes": {
                "type": "string",
                "maxLength": MAX_NOTES_BYTES,
                "description": "Short factual server label only."
            }
        }
    });
    let port_forward_branch = json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["profileId", "name", "kind", "localPort"],
        "properties": {
            "profileId": { "type": "string", "description": "Target saved SSH profile ID." },
            "name": { "type": "string", "description": "Display name for the port forward rule." },
            "kind": { "type": "string", "enum": ["local", "remote", "dynamic"] },
            "localPort": { "type": "integer", "description": "Local bind port (1..=65535)." },
            "remoteHost": { "type": "string", "description": "Optional when kind='local' or 'remote' (defaults to 127.0.0.1; must be loopback for 'remote'); omit for 'dynamic'." },
            "remotePort": { "type": "integer", "description": "Required when kind='local' or 'remote' (1..=65535); omit when kind='dynamic'." },
            "autoStart": { "type": "boolean" }
        }
    });
    let ai_provider_branch = json!({
        "type": "object",
        "additionalProperties": false,
        "anyOf": [
            { "required": ["preset"] },
            { "required": ["routeId"] }
        ],
        "properties": {
            "routeId": { "type": "string", "description": "Existing route ID to edit (provide routeId or preset)." },
            "preset": { "type": "string", "enum": ALLOWED_AI_PROVIDER_PRESETS, "description": "Provider preset to add (provide preset or routeId)." },
            "name": { "type": "string" },
            "baseUrl": { "type": "string" },
            "model": { "type": "string" },
            "models": ai_models_schema
        }
    });
    // Outer properties allow the union of branch keys under additionalProperties: false;
    // per-kind field constraints and enums are enforced by the oneOf branches and runtime validator.
    let draft_properties = json!({
        "name": { "type": "string" },
        "host": { "type": "string", "description": "Required for connectionProfile." },
        "port": { "type": "integer" },
        "username": { "type": "string" },
        "group": { "type": "string" },
        "tags": { "type": "array", "items": { "type": "string" } },
        "notes": { "type": "string" },
        "profileId": { "type": "string", "description": "Required for portForward." },
        "kind": { "type": "string", "description": "Required for portForward ('local' | 'remote' | 'dynamic')." },
        "localPort": { "type": "integer", "description": "Required for portForward (1..=65535)." },
        "remoteHost": { "type": "string", "description": "Optional for local/remote portForward (defaults to 127.0.0.1; loopback only for remote)." },
        "remotePort": { "type": "integer", "description": "Required for portForward when kind='local' or 'remote'; omit for 'dynamic'." },
        "autoStart": { "type": "boolean" },
        "routeId": { "type": "string", "description": "For aiProviderRoute: existing route ID to edit (provide routeId or preset)." },
        "preset": { "type": "string", "description": "For aiProviderRoute: provider preset to add (provide preset or routeId)." },
        "baseUrl": { "type": "string" },
        "model": { "type": "string" },
        "models": { "type": "array", "items": { "type": "object" } }
    });
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["kind", "summary", "draft"],
        "properties": {
            "kind": {
                "type": "string",
                "enum": ["connectionProfile", "portForward", "aiProviderRoute"]
            },
            "summary": { "type": "string" },
            "draft": {
                "type": "object",
                "additionalProperties": false,
                "properties": draft_properties,
                "oneOf": [
                    connection_branch,
                    port_forward_branch,
                    ai_provider_branch
                ]
            }
        }
    })
}

pub(crate) fn configure_ai_schema() -> Value {
    let catalog_models_schema = json!({
        "type": "array",
        "description": "Only for action='updateCatalog'. Model overrides to write into ~/.shellspan/models.json.",
        "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["id"],
            "properties": {
                "id": { "type": "string" },
                "displayName": { "type": "string" },
                "contextWindow": { "type": "integer" },
                "maxOutputTokens": { "type": "integer" },
                "requestOutputTokens": { "type": "integer" },
                "toolCalling": { "type": "string", "enum": ["supported", "unsupported", "unknown"] },
                "imageInput": { "type": "string", "enum": ["supported", "unsupported", "unknown"] }
            }
        }
    });
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["action"],
        "properties": {
            "action": {
                "type": "string",
                "enum": [
                    "updateCatalog",
                    "resetCatalog",
                    "updateRouteModel",
                    "setDefaultModel",
                    "switchSessionModel"
                ],
                "description": "Operation to perform: updateCatalog(profile, defaultModel|models), resetCatalog(), updateRouteModel(routeId, modelId, +>=1 property), setDefaultModel(routeId, modelId, scope?, reasoningEffort?), or switchSessionModel(routeId, modelId, reasoningEffort?)."
            },
            "profile": {
                "type": "string",
                "enum": ALLOWED_CATALOG_OVERRIDE_PROFILES,
                "description": "Required when action='updateCatalog'."
            },
            "defaultModel": {
                "type": "string",
                "description": "Only for action='updateCatalog' (sets catalog default model for profile). Never use for setDefaultModel; use 'modelId' instead."
            },
            "models": catalog_models_schema,
            "routeId": {
                "type": "string",
                "description": "Required for action='updateRouteModel', 'setDefaultModel' (including scope='global'), and 'switchSessionModel'."
            },
            "modelId": {
                "type": "string",
                "description": "Required for action='updateRouteModel', 'setDefaultModel', and 'switchSessionModel'."
            },
            "reasoningEffort": {
                "type": "string",
                "description": "Optional for action='setDefaultModel' or 'switchSessionModel'."
            },
            "scope": {
                "type": "string",
                "enum": ["global", "route"],
                "description": "Optional for action='setDefaultModel' (defaults to 'global'). Both 'global' and 'route' require 'routeId' and 'modelId'."
            },
            "displayName": {
                "type": "string",
                "description": "Optional model property for action='updateRouteModel'."
            },
            "contextWindow": {
                "type": "integer",
                "description": "Optional model property for action='updateRouteModel'."
            },
            "maxOutputTokens": {
                "type": "integer",
                "description": "Optional model property for action='updateRouteModel'."
            },
            "requestOutputTokens": {
                "type": "integer",
                "description": "Optional model property for action='updateRouteModel'."
            },
            "toolCalling": {
                "type": "string",
                "enum": ["supported", "unsupported", "unknown"],
                "description": "Optional model property for action='updateRouteModel'."
            },
            "imageInput": {
                "type": "string",
                "enum": ["supported", "unsupported", "unknown"],
                "description": "Optional model property for action='updateRouteModel'."
            }
        }
    })
}

pub(crate) fn terminal_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["action", "explanation"],
        "properties": {
            "action": {
                "type": "string",
                "enum": ["openProfile", "openLocal", "focus"],
                "description": "Terminal action: openProfile(profileId, initialDirectory?), openLocal(), or focus(terminalSessionId)."
            },
            "profileId": {
                "type": "string",
                "description": "Required when action='openProfile'."
            },
            "terminalSessionId": {
                "type": "string",
                "description": "Required when action='focus'."
            },
            "initialDirectory": {
                "type": "string",
                "description": "Optional initial working directory when action='openProfile'."
            },
            "explanation": {
                "type": "string",
                "description": "Short human-readable explanation for this terminal action."
            }
        }
    })
}

pub(crate) fn session_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["action", "explanation"],
        "properties": {
            "action": {
                "type": "string",
                "enum": ["create", "open", "sendPrompt", "status", "wait", "readResult", "stop"],
                "description": "Session action: create(title?, prompt?, profileId?, terminalSessionId?, autoStart?, focusNewSession?), open(targetSessionId), sendPrompt(targetSessionId, prompt), status(targetSessionId|targetSessionIds), wait(targetSessionId|targetSessionIds, waitMode?, timeoutMs?), readResult(targetSessionId, maxResultBytes?), or stop(targetSessionId)."
            },
            "title": {
                "type": "string",
                "description": "Optional session title when action='create'."
            },
            "prompt": {
                "type": "string",
                "description": "Required when action='sendPrompt'; optional initial prompt when action='create'."
            },
            "profileId": {
                "type": "string",
                "description": "Optional saved SSH profile ID to bind when action='create'."
            },
            "terminalSessionId": {
                "type": "string",
                "description": "Optional terminal session ID to bind when action='create'."
            },
            "targetSessionId": {
                "type": "string",
                "description": "Required for action='open', 'sendPrompt', 'readResult', and 'stop'; accepted for 'status' and 'wait' (alternative to targetSessionIds)."
            },
            "targetSessionIds": {
                "type": "array",
                "minItems": 1,
                "maxItems": MAX_WATCHED_SESSIONS,
                "items": { "type": "string" },
                "description": "For action='status' or 'wait': one or more session IDs (alternative to targetSessionId)."
            },
            "waitMode": {
                "type": "string",
                "enum": ["any", "all"],
                "default": "any",
                "description": "Optional when action='wait' (defaults to 'any')."
            },
            "timeoutMs": {
                "type": "integer",
                "minimum": MIN_WAIT_TIMEOUT_MS,
                "maximum": MAX_WAIT_TIMEOUT_MS,
                "default": DEFAULT_WAIT_TIMEOUT_MS,
                "description": "Optional timeout in milliseconds when action='wait'."
            },
            "maxResultBytes": {
                "type": "integer",
                "minimum": MIN_READ_RESULT_BYTES,
                "maximum": MAX_READ_RESULT_BYTES,
                "default": DEFAULT_READ_RESULT_BYTES,
                "description": "Optional result byte cap when action='readResult'."
            },
            "autoStart": {
                "type": "boolean",
                "default": true,
                "description": "Optional when action='create' (auto-runs initial prompt when permitted)."
            },
            "focusNewSession": {
                "type": "boolean",
                "default": false,
                "description": "Optional when action='create' (true focuses the newly created session)."
            },
            "explanation": {
                "type": "string",
                "description": "Short human-readable explanation for this session action."
            }
        }
    })
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AppActionCardKind {
    Navigation,
    Terminal,
    SftpPath,
    HostTool,
    AgentSession,
    ProposalDraft,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AppProposalKind {
    ConnectionProfile,
    PortForward,
    AiProviderRoute,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum AppUiAction {
    NavigateSection {
        section: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workbench_tab: Option<String>,
    },
    NavigateSettings {
        settings_section: String,
    },
    FocusTerminal {
        terminal_session_id: String,
    },
    ConnectTerminalProfile {
        profile_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initial_directory: Option<String>,
    },
    OpenLocalTerminal,
    OpenSftpPath {
        profile_id: String,
        path: String,
    },
    OpenHostTool {
        profile_id: String,
        tool: String,
    },
    OpenAgentSession {
        agent_session_id: String,
    },
    OpenProposalDraft {
        proposal_id: String,
        kind: AppProposalKind,
        draft: Value,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedactedProfileSummary {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) auth_method: String,
    pub(crate) has_jump_host: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) group: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) tags: Vec<String>,
    pub(crate) favorite: bool,
    pub(crate) port_forward_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedactedTerminalSummary {
    pub(crate) session_id: String,
    pub(crate) title: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) kind: String,
    pub(crate) status: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedactedPortForwardSummary {
    pub(crate) operation_id: String,
    pub(crate) profile_id: String,
    pub(crate) config_id: String,
    pub(crate) name: String,
    pub(crate) kind: String,
    pub(crate) status: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedactedAgentSessionSummary {
    pub(crate) session_id: String,
    pub(crate) title: String,
    pub(crate) status: String,
    pub(crate) ended: bool,
    pub(crate) archived: bool,
    pub(crate) is_root: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) target_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedactedAiModelSummary {
    pub(crate) id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) display_name: Option<String>,
    pub(crate) context_window: u64,
    pub(crate) max_output_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) request_output_tokens: Option<u64>,
    pub(crate) effective_output_budget: u64,
    pub(crate) tool_calling: crate::llm::catalog::Support,
    pub(crate) image_input: crate::llm::catalog::Support,
    pub(crate) source: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedactedAiRouteSummary {
    pub(crate) id: String,
    pub(crate) display_name: String,
    pub(crate) preset_id: String,
    pub(crate) adapter_id: String,
    pub(crate) base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) default_model: Option<String>,
    pub(crate) has_api_key: bool,
    pub(crate) is_default_route: bool,
    pub(crate) catalog_mode: String,
    pub(crate) models: Vec<String>,
    pub(crate) model_details: Vec<RedactedAiModelSummary>,
}

pub(crate) trait AppWorkspaceInspector: Send + Sync {
    fn list_profiles(&self) -> Result<Vec<RedactedProfileSummary>, String>;
    fn list_terminals(&self) -> Result<Vec<RedactedTerminalSummary>, String>;
    fn list_port_forwards(&self) -> Result<Vec<RedactedPortForwardSummary>, String>;
    fn list_ai_routes(&self) -> Result<Vec<RedactedAiRouteSummary>, String> {
        Ok(Vec::new())
    }
    fn apply_catalog_override(
        &self,
        _session_id: &str,
        _input: crate::llm::catalog::CatalogOverrideApplyInput,
    ) -> Result<crate::llm::catalog::CatalogDefaultsSnapshot, String> {
        Err("APP_CONFIGURE_AI_UNAVAILABLE: catalog configuration handler is not configured".into())
    }
    fn reset_catalog_overrides(
        &self,
        _session_id: &str,
    ) -> Result<crate::llm::catalog::CatalogDefaultsSnapshot, String> {
        Err("APP_CONFIGURE_AI_UNAVAILABLE: catalog configuration handler is not configured".into())
    }
    fn update_route_model(
        &self,
        _session_id: &str,
        _route_id: &str,
        _model_id: &str,
        _patch: &crate::llm::catalog::ModelOverridePatch,
    ) -> Result<
        (
            crate::llm::catalog::ModelDefinition,
            crate::llm::catalog::ModelDefinition,
        ),
        String,
    > {
        Err("APP_CONFIGURE_AI_UNAVAILABLE: route configuration handler is not configured".into())
    }
    fn set_default_model(
        &self,
        _route_id: &str,
        _model_id: &str,
        _reasoning_effort: Option<String>,
        _update_global_default: bool,
    ) -> Result<crate::llm::routes::ModelSelection, String> {
        Err("APP_CONFIGURE_AI_UNAVAILABLE: route configuration handler is not configured".into())
    }
    fn switch_session_model(
        &self,
        _session_id: &str,
        _route_id: &str,
        _model_id: &str,
        _reasoning_effort: Option<String>,
    ) -> Result<crate::llm::routes::ModelSelection, String> {
        Err("APP_CONFIGURE_AI_UNAVAILABLE: session model switcher is not configured".into())
    }
}

#[derive(Clone, Default)]
pub(crate) struct AppWorkspaceInspectorSlot {
    inner: Arc<Mutex<Option<Arc<dyn AppWorkspaceInspector>>>>,
}

impl AppWorkspaceInspectorSlot {
    pub(crate) fn install(&self, inspector: Arc<dyn AppWorkspaceInspector>) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "App workspace inspector slot is unavailable".to_string())?;
        *guard = Some(inspector);
        Ok(())
    }

    pub(crate) fn get(&self) -> Option<Arc<dyn AppWorkspaceInspector>> {
        self.inner.lock().ok().and_then(|guard| guard.clone())
    }
}

#[derive(Debug, Clone)]
pub(crate) struct AppCreateSessionRequest {
    pub(crate) title: Option<String>,
    pub(crate) prompt: Option<String>,
    pub(crate) profile_id: Option<String>,
    pub(crate) terminal_session_id: Option<String>,
    pub(crate) auto_start: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppCreatedSessionOutcome {
    pub(crate) session_id: String,
    pub(crate) title: String,
    pub(crate) started: bool,
    pub(crate) prompt_queued: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) target_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppSentPromptOutcome {
    pub(crate) session_id: String,
    pub(crate) title: String,
    pub(crate) started: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppStoppedSessionOutcome {
    pub(crate) session_id: String,
    pub(crate) title: String,
    pub(crate) status: String,
}

pub(crate) type AppStopSessionFuture<'a> = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<AppStoppedSessionOutcome, String>> + Send + 'a>,
>;

pub(crate) trait AppSessionCoordinator: Send + Sync {
    fn create_root_session(
        &self,
        origin_session_id: &str,
        request: AppCreateSessionRequest,
    ) -> Result<AppCreatedSessionOutcome, String>;

    fn send_prompt_to_root_session(
        &self,
        origin_session_id: &str,
        target_session_id: &str,
        prompt: String,
    ) -> Result<AppSentPromptOutcome, String>;

    fn stop_root_session(&self, target_session_id: &str) -> AppStopSessionFuture<'_>;
}

#[derive(Clone, Default)]
pub(crate) struct AppSessionCoordinatorSlot {
    inner: Arc<Mutex<Option<Arc<dyn AppSessionCoordinator>>>>,
}

impl AppSessionCoordinatorSlot {
    pub(crate) fn install(
        &self,
        coordinator: Arc<dyn AppSessionCoordinator>,
    ) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "App session coordinator slot is unavailable".to_string())?;
        *guard = Some(coordinator);
        Ok(())
    }

    pub(crate) fn get(&self) -> Option<Arc<dyn AppSessionCoordinator>> {
        self.inner.lock().ok().and_then(|guard| guard.clone())
    }
}

pub(crate) struct TauriAppSessionCoordinator {
    app: tauri::AppHandle,
}

impl TauriAppSessionCoordinator {
    pub(crate) fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }

    fn try_start_with_selection(
        &self,
        runtime: &super::AgentRuntime,
        session_id: &str,
        selection: Option<super::AgentSubagentModel>,
    ) -> bool {
        let Some(selected) = selection else {
            return false;
        };
        let llm = self.app.state::<crate::llm::runtime::LlmRuntime>();
        let Ok(routes) = llm.routes.snapshot() else {
            return false;
        };
        let Ok(route) = routes.route(&selected.route_id) else {
            return false;
        };
        let route_selection = crate::llm::routes::ModelSelection {
            route_id: selected.route_id,
            model_id: selected.model_id,
            reasoning_effort: selected.reasoning_effort,
        };
        let Ok(provider) = route.provider(&route_selection) else {
            return false;
        };
        let Ok(api_key) = llm.routes.credential(route) else {
            return false;
        };
        runtime.start(session_id, provider, api_key).is_ok()
    }
}

fn resolve_inherited_workbench_local_root(
    origin_target: Option<&AgentSessionTarget>,
    home: &std::path::Path,
    data_dir: &std::path::Path,
) -> Option<String> {
    let target = origin_target?;
    if target.target_id != super::prompt::WORKBENCH_ASK_TARGET_ID
        || target.local_sandbox_required.is_some()
    {
        return None;
    }
    let candidate = target
        .local_root
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            target
                .cwd
                .as_deref()
                .filter(|value| !value.trim().is_empty())
        })?;
    super::commands::validate_workbench_local_root(candidate, home, data_dir).ok()
}

impl AppSessionCoordinator for TauriAppSessionCoordinator {
    fn create_root_session(
        &self,
        origin_session_id: &str,
        request: AppCreateSessionRequest,
    ) -> Result<AppCreatedSessionOutcome, String> {
        let runtime = self.app.state::<super::AgentRuntime>();
        let origin_snapshot = runtime.session(origin_session_id)?;
        let inherited_permission = origin_snapshot
            .header
            .permission_mode
            .unwrap_or(AgentSessionPermissionMode::RequestApproval);
        let inherited_model = origin_snapshot.header.model_selection.clone();
        let inherited_local_root = self.app.path().home_dir().ok().and_then(|home| {
            let data_dir = crate::shellspan_data_dir(&home);
            resolve_inherited_workbench_local_root(
                origin_snapshot.header.target.as_ref(),
                &home,
                &data_dir,
            )
        });

        let (target, execution_surface, capability_scope, target_label) = if let Some(terminal_id) =
            request.terminal_session_id.as_deref()
        {
            let terminals = self.app.state::<crate::models::SessionManager>();
            let found = terminals
                .list_terminal_snapshots()?
                .into_iter()
                .find(|item| item.session_id == terminal_id)
                .ok_or_else(|| format!("Terminal session '{terminal_id}' was not found"))?;
            if found.status != crate::models::SessionStatus::Connected {
                return Err(format!(
                        "APP_ACTION_TERMINAL_DISCONNECTED: Terminal session '{}' is not connected; reconnect it first or target a saved profileId instead",
                        found.title
                    ));
            }
            let kind = match found.terminal_kind {
                crate::models::SessionTerminalKind::Local => "local",
                crate::models::SessionTerminalKind::Remote => "remote",
            };
            let label = found.title.clone();
            let resolved_profile_id = if let Some(profile_id) = request.profile_id.as_deref() {
                if kind != "remote" {
                    return Err(
                        "APP_ACTION_INVALID_TARGET: profileId cannot be combined with a local terminalSessionId"
                            .into(),
                    );
                }
                let db = self.app.state::<crate::db::Database>();
                let profile = db
                    .get_profile(profile_id)?
                    .ok_or_else(|| format!("Connection profile '{profile_id}' was not found"))?;
                if profile.host != found.host
                    || profile.port != found.port
                    || profile.username != found.username
                {
                    return Err(
                        "APP_ACTION_INVALID_TARGET: profileId does not match the selected terminalSessionId"
                            .into(),
                    );
                }
                Some(profile.id)
            } else if kind == "remote" {
                let db = self.app.state::<crate::db::Database>();
                db.list_profiles().ok().and_then(|rows| {
                    let matches: Vec<String> = rows
                        .into_iter()
                        .filter(|row| {
                            row.host == found.host
                                && row.port == found.port
                                && row.username == found.username
                        })
                        .map(|row| row.id)
                        .collect();
                    (matches.len() == 1).then(|| matches[0].clone())
                })
            } else {
                None
            };
            let target_obj = AgentSessionTarget {
                kind: kind.into(),
                target_id: format!("terminal-{terminal_id}"),
                session_id: terminal_id.into(),
                label: Some(label.clone()),
                profile_id: resolved_profile_id,
                host: if kind == "remote" {
                    Some(found.host)
                } else {
                    None
                },
                port: if kind == "remote" {
                    Some(found.port)
                } else {
                    None
                },
                username: if kind == "remote" {
                    Some(found.username)
                } else {
                    None
                },
                cwd: None,
                root_path: None,
                local_root: if kind == "remote" {
                    inherited_local_root.clone()
                } else {
                    None
                },
                source_root: None,
                remote_sandbox_required: None,
                local_sandbox_required: None,
            };
            let requires_direct = if kind == "remote" {
                let db = self.app.state::<crate::db::Database>();
                crate::known_hosts::known_hosts_path(&self.app)
                    .ok()
                    .and_then(|known_hosts| {
                        super::native_adapter::target_native(&target_obj)
                            .ok()
                            .and_then(|native| {
                                crate::remote_sandbox::binding_for_target(
                                    &native,
                                    &db,
                                    &known_hosts,
                                )
                                .ok()
                                .flatten()
                            })
                    })
                    .is_some_and(|binding| binding.state.policy.is_some())
            } else {
                let db = self.app.state::<crate::db::Database>();
                db.agent_sandbox_enabled().unwrap_or(false)
            };
            let surface = if requires_direct {
                AgentExecutionSurface::Direct
            } else {
                AgentExecutionSurface::BoundTerminal
            };
            (Some(target_obj), surface, None, Some(label))
        } else if let Some(profile_id) = request.profile_id.as_deref() {
            let db = self.app.state::<crate::db::Database>();
            let row = db
                .list_profiles()?
                .into_iter()
                .find(|item| item.id == profile_id)
                .ok_or_else(|| format!("Connection profile '{profile_id}' was not found"))?;
            let label = row.name.clone();
            (
                Some(AgentSessionTarget {
                    kind: "remote".into(),
                    target_id: format!("profile-{profile_id}"),
                    session_id: format!("direct-{profile_id}"),
                    label: Some(label.clone()),
                    profile_id: Some(row.id),
                    host: Some(row.host),
                    port: Some(row.port),
                    username: Some(row.username),
                    cwd: None,
                    root_path: None,
                    local_root: inherited_local_root,
                    source_root: None,
                    remote_sandbox_required: None,
                    local_sandbox_required: None,
                }),
                AgentExecutionSurface::Direct,
                None,
                Some(label),
            )
        } else {
            const WORKBENCH_TARGET_ID: &str = "workbench-ai";
            (
                Some(AgentSessionTarget {
                    kind: "local".into(),
                    target_id: WORKBENCH_TARGET_ID.into(),
                    session_id: WORKBENCH_TARGET_ID.into(),
                    label: Some("ShellSpan Workbench".into()),
                    profile_id: None,
                    host: None,
                    port: None,
                    username: None,
                    cwd: None,
                    root_path: None,
                    local_root: None,
                    source_root: None,
                    remote_sandbox_required: None,
                    local_sandbox_required: None,
                }),
                AgentExecutionSurface::Direct,
                Some(AgentCapabilityScope {
                    tool_names: vec![super::user_questions::TOOL_NAME.into()],
                    effects: vec![AgentSessionEffect::None],
                    target_ids: vec![WORKBENCH_TARGET_ID.into()],
                }),
                None,
            )
        };

        let origin_is_agent_workspace = origin_session_id.starts_with("agent-workspace-")
            || origin_session_id.starts_with("focus-")
            || origin_session_id.starts_with("workbench-agent-");
        let session_id = if target
            .as_ref()
            .is_some_and(|t| t.target_id == super::prompt::WORKBENCH_ASK_TARGET_ID)
        {
            format!("ask-workbench-{}", Uuid::new_v4())
        } else if let Some(terminal_id) = request.terminal_session_id.as_deref() {
            if origin_is_agent_workspace {
                format!("agent-workspace-agent-{terminal_id}-{}", Uuid::new_v4())
            } else {
                format!("agent-{terminal_id}-{}", Uuid::new_v4())
            }
        } else if let Some(profile_id) = request.profile_id.as_deref() {
            format!("agent-direct-{profile_id}-{}", Uuid::new_v4())
        } else {
            format!("agent-{}", Uuid::new_v4())
        };
        let task_id = format!("task-{}", Uuid::new_v4());
        let fallback_goal = request
            .title
            .as_deref()
            .or(request.prompt.as_deref())
            .unwrap_or("New ShellSpan session")
            .chars()
            .take(120)
            .collect::<String>();

        let mut create_request = CreateAgentSessionRequest {
            session_id: session_id.clone(),
            task_id,
            goal: fallback_goal.clone(),
            parent_session_id: None,
            continued_from_session_id: None,
            target,
            permission_mode: Some(inherited_permission),
            execution_surface,
            success_criteria: Vec::new(),
            capability_scope,
            subagent: None,
        };
        let created_sandbox =
            super::commands::apply_connection_sandbox(&self.app, &mut create_request, false)?;
        let snapshot = match runtime.create_session(create_request) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                super::commands::rollback_created_local_sandbox(&self.app, created_sandbox);
                return Err(error);
            }
        };
        runtime.record_orchestrated_session(&session_id, origin_session_id);

        let final_title = if let Some(title) = request.title.as_deref() {
            let _ = runtime.rename_session(AgentSessionRenameInput {
                session_id: session_id.clone(),
                expected_revision: snapshot.event_count,
                client_operation_id: format!("app-rename-{}", Uuid::new_v4()),
                title: title.into(),
            });
            title.to_string()
        } else {
            fallback_goal
        };

        let mut prompt_queued = false;
        let mut started = false;
        if let Some(prompt) = request.prompt {
            let message_id = format!("msg-{}", Uuid::new_v4());
            let submission_id = format!("sub-{}", Uuid::new_v4());
            runtime.receive_submission(
                &session_id,
                message_id,
                submission_id,
                prompt,
                None,
                AgentInboxLane::NextTurn,
                false,
                None,
            )?;
            prompt_queued = true;
            if request.auto_start {
                started = self.try_start_with_selection(&runtime, &session_id, inherited_model);
            }
        }

        Ok(AppCreatedSessionOutcome {
            session_id,
            title: final_title,
            started,
            prompt_queued,
            target_label,
        })
    }

    fn send_prompt_to_root_session(
        &self,
        origin_session_id: &str,
        target_session_id: &str,
        prompt: String,
    ) -> Result<AppSentPromptOutcome, String> {
        let runtime = self.app.state::<super::AgentRuntime>();
        let target = runtime.session(target_session_id)?;
        if target.header.parent_session_id.is_some() || target.header.subagent.is_some() {
            return Err(
                "APP_ACTION_INVALID_TARGET: sendPrompt targets only independent root sessions; use send_child_input for subagents"
                    .into(),
            );
        }
        if target.archived {
            return Err("APP_ACTION_INVALID_TARGET: target session is archived".into());
        }
        if target.ended {
            return Err("APP_ACTION_INVALID_TARGET: target session has ended".into());
        }
        let selection = target.header.model_selection.clone().or_else(|| {
            runtime
                .session(origin_session_id)
                .ok()
                .and_then(|origin| origin.header.model_selection)
        });
        let message_id = format!("msg-{}", Uuid::new_v4());
        let submission_id = format!("sub-{}", Uuid::new_v4());
        runtime.receive_submission(
            target_session_id,
            message_id,
            submission_id,
            prompt,
            None,
            AgentInboxLane::NextTurn,
            false,
            None,
        )?;
        runtime.record_orchestrated_session(target_session_id, origin_session_id);
        let started = self.try_start_with_selection(&runtime, target_session_id, selection);
        let title = target.header.title.unwrap_or(target.header.goal);
        Ok(AppSentPromptOutcome {
            session_id: target_session_id.into(),
            title,
            started,
        })
    }

    fn stop_root_session(&self, target_session_id: &str) -> AppStopSessionFuture<'_> {
        let target_id = target_session_id.to_string();
        Box::pin(async move {
            let runtime = self.app.state::<super::AgentRuntime>();
            let target = runtime.session(&target_id)?;
            if target.header.parent_session_id.is_some() || target.header.subagent.is_some() {
                return Err(
                    "APP_ACTION_INVALID_TARGET: stop targets only independent root sessions; use cancel_child_agent for subagents"
                        .into(),
                );
            }
            if target.archived {
                return Err("APP_ACTION_INVALID_TARGET: target session is archived".into());
            }
            let updated = runtime.interrupt(&target_id).await?;
            let title = updated.header.title.unwrap_or(updated.header.goal);
            let status = session_status_str(updated.status).to_string();
            Ok(AppStoppedSessionOutcome {
                session_id: target_id,
                title,
                status,
            })
        })
    }
}

pub(crate) struct TauriAppWorkspaceInspector {
    app: tauri::AppHandle,
}

impl TauriAppWorkspaceInspector {
    pub(crate) fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

impl AppWorkspaceInspector for TauriAppWorkspaceInspector {
    fn list_profiles(&self) -> Result<Vec<RedactedProfileSummary>, String> {
        let db = self.app.state::<crate::db::Database>();
        let rows = db.list_profiles()?;
        Ok(rows.into_iter().map(redact_profile_row).collect())
    }

    fn list_terminals(&self) -> Result<Vec<RedactedTerminalSummary>, String> {
        let sessions = self.app.state::<crate::models::SessionManager>();
        let snapshots = sessions.list_terminal_snapshots()?;
        Ok(snapshots
            .into_iter()
            .map(|item| RedactedTerminalSummary {
                session_id: item.session_id,
                title: item.title,
                host: item.host,
                port: item.port,
                username: item.username,
                kind: match item.terminal_kind {
                    crate::models::SessionTerminalKind::Local => "local".into(),
                    crate::models::SessionTerminalKind::Remote => "remote".into(),
                },
                status: format!("{:?}", item.status).to_lowercase(),
            })
            .collect())
    }

    fn list_port_forwards(&self) -> Result<Vec<RedactedPortForwardSummary>, String> {
        let manager = self.app.state::<crate::port_forward::PortForwardManager>();
        let runtimes = manager.list()?;
        Ok(runtimes
            .into_iter()
            .map(|runtime| RedactedPortForwardSummary {
                operation_id: runtime.operation_id,
                profile_id: runtime.profile_id,
                config_id: runtime.config_id,
                name: runtime.name,
                kind: serde_json::to_value(runtime.kind)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_string))
                    .unwrap_or_else(|| "local".into()),
                status: serde_json::to_value(runtime.status)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_string))
                    .unwrap_or_else(|| "idle".into()),
            })
            .collect())
    }

    fn list_ai_routes(&self) -> Result<Vec<RedactedAiRouteSummary>, String> {
        let Some(llm) = self.app.try_state::<crate::llm::runtime::LlmRuntime>() else {
            return Ok(Vec::new());
        };
        let snapshot = llm.routes.snapshot()?;
        let default_route_id = snapshot
            .default_selection
            .as_ref()
            .map(|selection| selection.route_id.as_str());
        Ok(snapshot
            .routes
            .iter()
            .map(|route| {
                let catalog_mode = if route.models.is_some() {
                    "explicit"
                } else if route.model_overrides.is_some() {
                    "overrides"
                } else {
                    "inherited"
                };
                let catalog = route.model_catalog().unwrap_or_default();
                let models = catalog.keys().cloned().collect();
                let model_details = catalog
                    .into_iter()
                    .map(|(model_id, def)| {
                        let source = if route.models.is_some() {
                            "routeExplicit"
                        } else if route
                            .model_overrides
                            .as_ref()
                            .is_some_and(|overrides| overrides.contains_key(&model_id))
                        {
                            "routeOverride"
                        } else if crate::llm::catalog::is_model_overridden_in_catalog(
                            &route.preset_id,
                            &model_id,
                        ) {
                            "catalogOverride"
                        } else {
                            "builtin"
                        };
                        let effective_output_budget = def.output_token_budget();
                        RedactedAiModelSummary {
                            id: model_id,
                            display_name: def.display_name,
                            context_window: def.context_window,
                            max_output_tokens: def.max_output_tokens,
                            request_output_tokens: def.request_output_tokens,
                            effective_output_budget,
                            tool_calling: def.tool_calling,
                            image_input: def.image_input,
                            source: source.to_string(),
                        }
                    })
                    .collect();
                RedactedAiRouteSummary {
                    id: route.id.clone(),
                    display_name: route.display_name.clone(),
                    preset_id: route.preset_id.clone(),
                    adapter_id: route.adapter_id.clone(),
                    base_url: route.base_url.clone(),
                    default_model: route.defaults.as_ref().map(|d| d.model_id.clone()),
                    has_api_key: !matches!(route.auth, crate::llm::routes::RouteAuth::None),
                    is_default_route: default_route_id == Some(route.id.as_str()),
                    catalog_mode: catalog_mode.to_string(),
                    models,
                    model_details,
                }
            })
            .collect())
    }

    fn apply_catalog_override(
        &self,
        session_id: &str,
        input: crate::llm::catalog::CatalogOverrideApplyInput,
    ) -> Result<crate::llm::catalog::CatalogDefaultsSnapshot, String> {
        let profile = input.profile.clone();
        let database = self
            .app
            .try_state::<crate::db::Database>()
            .ok_or_else(|| "APP_CONFIGURE_AI_UNAVAILABLE: database is unavailable".to_string())?;
        let snapshot = crate::llm::catalog::apply_runtime_override_input(database.inner(), input)?;
        self.refresh_live_session_model(session_id, None, Some(&profile));
        let _ = self
            .app
            .emit("ai-config-updated", json!({ "reason": "updateCatalog" }));
        Ok(snapshot)
    }

    fn reset_catalog_overrides(
        &self,
        session_id: &str,
    ) -> Result<crate::llm::catalog::CatalogDefaultsSnapshot, String> {
        let llm = self
            .app
            .try_state::<crate::llm::runtime::LlmRuntime>()
            .ok_or_else(|| {
                "APP_CONFIGURE_AI_UNAVAILABLE: LLM runtime is unavailable".to_string()
            })?;
        let snapshot = llm.routes.reset_catalog_overrides()?;
        self.refresh_live_session_model(session_id, None, None);
        let _ = self
            .app
            .emit("ai-config-updated", json!({ "reason": "resetCatalog" }));
        Ok(snapshot)
    }

    fn update_route_model(
        &self,
        session_id: &str,
        route_id: &str,
        model_id: &str,
        patch: &crate::llm::catalog::ModelOverridePatch,
    ) -> Result<
        (
            crate::llm::catalog::ModelDefinition,
            crate::llm::catalog::ModelDefinition,
        ),
        String,
    > {
        let llm = self
            .app
            .try_state::<crate::llm::runtime::LlmRuntime>()
            .ok_or_else(|| {
                "APP_CONFIGURE_AI_UNAVAILABLE: LLM runtime is unavailable".to_string()
            })?;
        let result = llm
            .routes
            .update_route_model_patch(route_id, model_id, patch)?;
        self.refresh_live_session_model(session_id, Some(route_id), None);
        let _ = self
            .app
            .emit("ai-config-updated", json!({ "reason": "updateRouteModel" }));
        Ok(result)
    }

    fn set_default_model(
        &self,
        route_id: &str,
        model_id: &str,
        reasoning_effort: Option<String>,
        update_global_default: bool,
    ) -> Result<crate::llm::routes::ModelSelection, String> {
        let llm = self
            .app
            .try_state::<crate::llm::runtime::LlmRuntime>()
            .ok_or_else(|| {
                "APP_CONFIGURE_AI_UNAVAILABLE: LLM runtime is unavailable".to_string()
            })?;
        let selection = llm.routes.set_default_model_selection(
            route_id,
            model_id,
            reasoning_effort,
            update_global_default,
        )?;
        let _ = self
            .app
            .emit("ai-config-updated", json!({ "reason": "setDefaultModel" }));
        Ok(selection)
    }

    fn switch_session_model(
        &self,
        session_id: &str,
        route_id: &str,
        model_id: &str,
        reasoning_effort: Option<String>,
    ) -> Result<crate::llm::routes::ModelSelection, String> {
        let llm = self
            .app
            .try_state::<crate::llm::runtime::LlmRuntime>()
            .ok_or_else(|| {
                "APP_CONFIGURE_AI_UNAVAILABLE: LLM runtime is unavailable".to_string()
            })?;
        let runtime = self.app.try_state::<super::AgentRuntime>().ok_or_else(|| {
            "APP_CONFIGURE_AI_UNAVAILABLE: agent runtime is unavailable".to_string()
        })?;
        let snapshot = llm.routes.snapshot()?;
        let route = snapshot.route(route_id)?;
        let selection = crate::llm::routes::ModelSelection {
            route_id: route_id.to_string(),
            model_id: model_id.to_string(),
            reasoning_effort,
        };
        let provider = route.provider(&selection)?;
        let api_key = llm.routes.credential(route)?;
        runtime.select_model(session_id, provider, api_key)?;
        Ok(selection)
    }
}

impl TauriAppWorkspaceInspector {
    fn refresh_live_session_model(
        &self,
        session_id: &str,
        affected_route_id: Option<&str>,
        affected_profile: Option<&str>,
    ) {
        let Some(llm) = self.app.try_state::<crate::llm::runtime::LlmRuntime>() else {
            return;
        };
        let Some(runtime) = self.app.try_state::<super::AgentRuntime>() else {
            return;
        };
        let Ok(session) = runtime.session(session_id) else {
            return;
        };
        let Some(current) = session.header.model_selection else {
            return;
        };
        let Ok(routes) = llm.routes.snapshot() else {
            return;
        };
        let Ok(route) = routes.route(&current.route_id) else {
            return;
        };
        let should_refresh = match (affected_route_id, affected_profile) {
            (Some(route_id), _) => route.id == route_id,
            (None, Some(profile)) => route.models.is_none() && route.preset_id == profile,
            (None, None) => route.models.is_none(),
        };
        if !should_refresh {
            return;
        }
        let selection = crate::llm::routes::ModelSelection {
            route_id: route.id.clone(),
            model_id: current.model_id.clone(),
            reasoning_effort: current.reasoning_effort.clone(),
        };
        let Ok(provider) = route.provider(&selection) else {
            return;
        };
        let Ok(api_key) = llm.routes.credential(route) else {
            return;
        };
        let _ = runtime.select_model(session_id, provider, api_key);
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileOrganizationMeta {
    #[serde(default)]
    group: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    favorite: bool,
    #[serde(default)]
    port_forwards: Vec<Value>,
}

pub(crate) fn redact_profile_row(row: crate::models::ProfileRow) -> RedactedProfileSummary {
    let org = row
        .organization_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<ProfileOrganizationMeta>(raw).ok())
        .unwrap_or_default();
    RedactedProfileSummary {
        id: row.id,
        name: row.name,
        host: row.host,
        port: row.port,
        username: row.username,
        auth_method: row.auth_method.as_str().into(),
        has_jump_host: row
            .jump_host_config
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty()),
        group: org.group.filter(|value| !value.trim().is_empty()),
        tags: org
            .tags
            .into_iter()
            .map(|tag| tag.trim().to_string())
            .filter(|tag| !tag.is_empty())
            .take(MAX_TAGS)
            .collect(),
        favorite: org.favorite,
        port_forward_count: org.port_forwards.len(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppInspectArguments {
    resource: String,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppNavigateArguments {
    target: String,
    #[serde(default)]
    section: Option<String>,
    #[serde(default)]
    workbench_tab: Option<String>,
    #[serde(default)]
    settings_section: Option<String>,
    #[serde(default)]
    terminal_session_id: Option<String>,
    #[serde(default)]
    profile_id: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    host_tool: Option<String>,
    #[serde(default)]
    agent_session_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppProposeActionArguments {
    kind: AppProposalKind,
    summary: String,
    draft: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppTerminalArguments {
    action: String,
    #[serde(default)]
    profile_id: Option<String>,
    #[serde(default)]
    terminal_session_id: Option<String>,
    #[serde(default)]
    initial_directory: Option<String>,
    explanation: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppSessionArguments {
    action: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    profile_id: Option<String>,
    #[serde(default)]
    terminal_session_id: Option<String>,
    #[serde(default)]
    target_session_id: Option<String>,
    #[serde(default)]
    target_session_ids: Option<Vec<String>>,
    #[serde(default)]
    wait_mode: Option<String>,
    #[serde(default)]
    timeout_ms: Option<u64>,
    #[serde(default)]
    max_result_bytes: Option<usize>,
    #[serde(default)]
    auto_start: Option<bool>,
    #[serde(default)]
    focus_new_session: Option<bool>,
    explanation: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectionProfileDraft {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    notes: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PortForwardDraft {
    profile_id: String,
    name: String,
    kind: String,
    local_port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote_port: Option<u16>,
    #[serde(default)]
    auto_start: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AiProviderRouteModelDraft {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    max_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_output_tokens: Option<u64>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AiProviderRouteDraft {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    route_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preset: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    models: Vec<AiProviderRouteModelDraft>,
}

pub(crate) struct AppControlExecution {
    pub(crate) summary: String,
    pub(crate) data: Value,
    pub(crate) extra_payloads: Vec<AgentSessionEventPayload>,
}

fn ensure_secret_free(field: &str, value: &str) -> Result<(), String> {
    if crate::redaction::redact_sensitive_text(value) != value {
        return Err(format!(
            "APP_ACTION_REDACTION_REQUIRED: field '{field}' contains credentials or secrets; remove all sensitive values and retry"
        ));
    }
    Ok(())
}

fn matches_query(haystack: &str, query: Option<&str>) -> bool {
    let Some(query) = query.map(str::trim).filter(|q| !q.is_empty()) else {
        return true;
    };
    haystack.to_lowercase().contains(&query.to_lowercase())
}

pub(crate) struct AppControlCallContext<'a> {
    pub(crate) session_id: &'a str,
    pub(crate) is_subagent: bool,
    pub(crate) permission_mode: AgentSessionPermissionMode,
    pub(crate) call_id: &'a str,
    pub(crate) sessions_created_in_turn: usize,
    pub(crate) sessions: &'a AgentSessionStore,
    pub(crate) inspector: Option<&'a dyn AppWorkspaceInspector>,
    pub(crate) coordinator: Option<&'a dyn AppSessionCoordinator>,
}

pub(crate) fn execute_app_control_tool(
    ctx: AppControlCallContext<'_>,
    tool_name: &str,
    arguments: Value,
) -> Result<AppControlExecution, String> {
    match tool_name {
        APP_INSPECT_TOOL => execute_inspect(arguments, ctx.sessions, ctx.inspector),
        APP_NAVIGATE_TOOL => {
            ensure_root_session(ctx.is_subagent, tool_name)?;
            execute_navigate(ctx.call_id, arguments, ctx.inspector)
        }
        APP_PROPOSE_ACTION_TOOL => {
            ensure_root_session(ctx.is_subagent, tool_name)?;
            execute_propose_action(ctx.call_id, arguments, ctx.inspector)
        }
        APP_CONFIGURE_AI_TOOL => {
            ensure_root_session(ctx.is_subagent, tool_name)?;
            execute_configure_ai(ctx, arguments)
        }
        APP_TERMINAL_TOOL => {
            ensure_root_session(ctx.is_subagent, tool_name)?;
            execute_terminal(ctx.call_id, arguments, ctx.inspector)
        }
        APP_SESSION_TOOL => {
            ensure_root_session(ctx.is_subagent, tool_name)?;
            execute_session(ctx, arguments)
        }
        _ => Err(format!("unknown app control tool: {tool_name}")),
    }
}

fn ensure_root_session(is_subagent: bool, tool_name: &str) -> Result<(), String> {
    if is_subagent {
        return Err(format!(
            "APP_ACTION_ROOT_ONLY: {tool_name} can only be invoked by a root Session to protect user UI focus"
        ));
    }
    Ok(())
}

fn execute_inspect(
    arguments: Value,
    sessions: &AgentSessionStore,
    inspector: Option<&dyn AppWorkspaceInspector>,
) -> Result<AppControlExecution, String> {
    let args: AppInspectArguments = serde_json::from_value(arguments)
        .map_err(|e| format!("Invalid app_inspect arguments: {e}"))?;
    let limit = args
        .limit
        .unwrap_or(DEFAULT_INSPECT_LIMIT)
        .clamp(1, MAX_INSPECT_LIMIT);
    let query = args.query.as_deref();

    match args.resource.as_str() {
        "profiles" => {
            let Some(inspector) = inspector else {
                return Err(
                    "APP_INSPECT_UNAVAILABLE: workspace inspector is not configured".into(),
                );
            };
            let mut items: Vec<RedactedProfileSummary> = inspector
                .list_profiles()?
                .into_iter()
                .filter(|item| {
                    matches_query(
                        &format!(
                            "{} {} {} {} {}",
                            item.name,
                            item.host,
                            item.username,
                            item.group.as_deref().unwrap_or(""),
                            item.tags.join(" ")
                        ),
                        query,
                    )
                })
                .collect();
            let total = items.len();
            items.truncate(limit);
            Ok(AppControlExecution {
                summary: format!(
                    "Inspected {} of {} saved connection profiles",
                    items.len(),
                    total
                ),
                data: json!({
                    "resource": "profiles",
                    "total": total,
                    "items": items,
                }),
                extra_payloads: Vec::new(),
            })
        }
        "terminals" => {
            let Some(inspector) = inspector else {
                return Err(
                    "APP_INSPECT_UNAVAILABLE: workspace inspector is not configured".into(),
                );
            };
            let mut items: Vec<RedactedTerminalSummary> = inspector
                .list_terminals()?
                .into_iter()
                .filter(|item| {
                    matches_query(
                        &format!(
                            "{} {} {} {}",
                            item.title, item.host, item.username, item.session_id
                        ),
                        query,
                    )
                })
                .collect();
            let total = items.len();
            items.truncate(limit);
            Ok(AppControlExecution {
                summary: format!(
                    "Inspected {} of {} open terminal sessions",
                    items.len(),
                    total
                ),
                data: json!({
                    "resource": "terminals",
                    "total": total,
                    "items": items,
                }),
                extra_payloads: Vec::new(),
            })
        }
        "portForwards" => {
            let Some(inspector) = inspector else {
                return Err(
                    "APP_INSPECT_UNAVAILABLE: workspace inspector is not configured".into(),
                );
            };
            let mut items: Vec<RedactedPortForwardSummary> = inspector
                .list_port_forwards()?
                .into_iter()
                .filter(|item| {
                    matches_query(
                        &format!(
                            "{} {} {} {}",
                            item.name, item.profile_id, item.kind, item.status
                        ),
                        query,
                    )
                })
                .collect();
            let total = items.len();
            items.truncate(limit);
            Ok(AppControlExecution {
                summary: format!(
                    "Inspected {} of {} port-forward runtimes",
                    items.len(),
                    total
                ),
                data: json!({
                    "resource": "portForwards",
                    "total": total,
                    "items": items,
                }),
                extra_payloads: Vec::new(),
            })
        }
        "sessions" => {
            let page = sessions.list_page(AgentSessionListRequest {
                cursor: None,
                limit: MAX_INSPECT_LIMIT,
            })?;
            let mut items: Vec<RedactedAgentSessionSummary> =
                page.sessions
                    .into_iter()
                    .map(|item| {
                        let title = item
                            .header
                            .title
                            .clone()
                            .unwrap_or_else(|| item.header.goal.clone());
                        let target_label = item.header.target.as_ref().and_then(|target| {
                            target.label.clone().or_else(|| target.host.clone())
                        });
                        RedactedAgentSessionSummary {
                            session_id: item.header.session_id,
                            title,
                            status: serde_json::to_value(item.status)
                                .ok()
                                .and_then(|v| v.as_str().map(str::to_string))
                                .unwrap_or_else(|| "idle".into()),
                            ended: item.ended,
                            archived: item.archived,
                            is_root: item.header.parent_session_id.is_none()
                                && item.header.subagent.is_none(),
                            target_label,
                        }
                    })
                    .filter(|item| {
                        matches_query(
                            &format!(
                                "{} {} {}",
                                item.title,
                                item.session_id,
                                item.target_label.as_deref().unwrap_or("")
                            ),
                            query,
                        )
                    })
                    .collect();
            let total = items.len();
            items.truncate(limit);
            Ok(AppControlExecution {
                summary: format!("Inspected {} of {} AI sessions", items.len(), total),
                data: json!({
                    "resource": "sessions",
                    "total": total,
                    "items": items,
                }),
                extra_payloads: Vec::new(),
            })
        }
        "aiProviders" => {
            let Some(inspector) = inspector else {
                return Err(
                    "APP_INSPECT_UNAVAILABLE: workspace inspector is not configured".into(),
                );
            };
            let mut items: Vec<RedactedAiRouteSummary> = inspector
                .list_ai_routes()?
                .into_iter()
                .filter(|item| {
                    matches_query(
                        &format!(
                            "{} {} {} {} {} {}",
                            item.id,
                            item.display_name,
                            item.preset_id,
                            item.base_url,
                            item.default_model.as_deref().unwrap_or(""),
                            item.models.join(" ")
                        ),
                        query,
                    )
                })
                .collect();
            let total = items.len();
            items.truncate(limit);
            let catalog_snapshot = crate::llm::catalog::catalog_defaults_snapshot();
            Ok(AppControlExecution {
                summary: format!(
                    "Inspected {} of {} configured AI providers",
                    items.len(),
                    total
                ),
                data: json!({
                    "resource": "aiProviders",
                    "total": total,
                    "items": items,
                    "catalogConfig": {
                        "configPath": catalog_snapshot.config_path,
                        "schemaPath": catalog_snapshot.schema_path,
                        "configExists": catalog_snapshot.config_exists,
                        "hasOverrides": catalog_snapshot.has_overrides,
                        "overrideModelCount": catalog_snapshot.override_model_count,
                        "loadError": catalog_snapshot.load_error,
                    },
                }),
                extra_payloads: Vec::new(),
            })
        }
        other => Err(format!("Unsupported app_inspect resource: {other}")),
    }
}

fn validate_allowed(value: &str, allowed: &[&str], field: &str) -> Result<(), String> {
    if allowed.contains(&value) {
        Ok(())
    } else {
        Err(format!("Invalid {field}: {value}"))
    }
}

fn format_missing_fields_error(context: &str, missing: &[&str], hint: Option<&str>) -> String {
    let fields = missing
        .iter()
        .map(|field| format!("'{field}'"))
        .collect::<Vec<_>>()
        .join(" and ");
    match hint {
        Some(hint) => format!("{context} requires {fields} ({hint})"),
        None => format!("{context} requires {fields}"),
    }
}

fn require_configure_ai_route_and_model(
    action: &str,
    args: &AppConfigureAiArguments,
) -> Result<(String, String), String> {
    let route_id = args
        .route_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let model_id = args
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let mut missing = Vec::new();
    if route_id.is_none() {
        missing.push("routeId");
    }
    if model_id.is_none() {
        missing.push("modelId");
    }
    if !missing.is_empty() {
        let hint = if model_id.is_none()
            && args
                .default_model
                .as_deref()
                .map(str::trim)
                .is_some_and(|v| !v.is_empty())
        {
            Some("use 'modelId', not 'defaultModel'; 'defaultModel' is only for updateCatalog")
        } else {
            None
        };
        return Err(format_missing_fields_error(
            &format!("app_configure_ai {action}"),
            &missing,
            hint,
        ));
    }
    Ok((
        route_id.unwrap().to_string(),
        model_id.unwrap().to_string(),
    ))
}

fn execute_navigate(
    call_id: &str,
    arguments: Value,
    inspector: Option<&dyn AppWorkspaceInspector>,
) -> Result<AppControlExecution, String> {
    let args: AppNavigateArguments = serde_json::from_value(arguments)
        .map_err(|e| format!("Invalid app_navigate arguments: {e}"))?;

    let (action, card_kind, title, subtitle) = match args.target.as_str() {
        "section" => {
            let section = args
                .section
                .ok_or("app_navigate target 'section' requires 'section'")?;
            validate_allowed(&section, &["workbench", "terminal", "sftp"], "section")?;
            if let Some(tab) = args.workbench_tab.as_deref() {
                validate_allowed(
                    tab,
                    &[
                        "connections",
                        "portForwards",
                        "knownHosts",
                        "keychain",
                        "monitor",
                        "logs",
                    ],
                    "workbenchTab",
                )?;
            }
            let title = format!("Open {section}");
            let subtitle = args.workbench_tab.clone();
            (
                AppUiAction::NavigateSection {
                    section,
                    workbench_tab: args.workbench_tab,
                },
                AppActionCardKind::Navigation,
                title,
                subtitle,
            )
        }
        "workbenchTab" => {
            let tab = args
                .workbench_tab
                .ok_or("app_navigate target 'workbenchTab' requires 'workbenchTab'")?;
            validate_allowed(
                &tab,
                &[
                    "connections",
                    "portForwards",
                    "knownHosts",
                    "keychain",
                    "monitor",
                    "logs",
                ],
                "workbenchTab",
            )?;
            let title = format!("Open workbench/{tab}");
            (
                AppUiAction::NavigateSection {
                    section: "workbench".into(),
                    workbench_tab: Some(tab),
                },
                AppActionCardKind::Navigation,
                title,
                None,
            )
        }
        "settings" => {
            let settings_section = args.settings_section.unwrap_or_else(|| "general".into());
            validate_allowed(
                &settings_section,
                &[
                    "appearance",
                    "general",
                    "notifications",
                    "terminal",
                    "sftp",
                    "ai",
                    "storage",
                    "shortcuts",
                    "experimental",
                    "feedback",
                ],
                "settingsSection",
            )?;
            let title = format!("Open settings/{settings_section}");
            (
                AppUiAction::NavigateSettings { settings_section },
                AppActionCardKind::Navigation,
                title,
                None,
            )
        }
        "terminal" => {
            let terminal_session_id = args
                .terminal_session_id
                .ok_or("app_navigate target 'terminal' requires 'terminalSessionId'")?;
            super::session::validate_identifier(&terminal_session_id, "terminalSessionId")?;
            let subtitle = inspector
                .and_then(|i| i.list_terminals().ok())
                .and_then(|list| {
                    list.into_iter()
                        .find(|item| item.session_id == terminal_session_id)
                        .map(|item| item.title)
                });
            (
                AppUiAction::FocusTerminal {
                    terminal_session_id: terminal_session_id.clone(),
                },
                AppActionCardKind::Terminal,
                "Focus terminal".into(),
                subtitle.or(Some(terminal_session_id)),
            )
        }
        "sftpPath" => {
            let mut missing = Vec::new();
            if args.profile_id.is_none() {
                missing.push("profileId");
            }
            if args.path.is_none() {
                missing.push("path");
            }
            if !missing.is_empty() {
                return Err(format_missing_fields_error(
                    "app_navigate target 'sftpPath'",
                    &missing,
                    None,
                ));
            }
            let profile_id = args.profile_id.unwrap();
            let path = args.path.unwrap();
            super::session::validate_identifier(&profile_id, "profileId")?;
            if path.trim().is_empty() || path.len() > MAX_PATH_BYTES || path.contains('\0') {
                return Err("Invalid SFTP path".into());
            }
            let profile_name = inspector
                .and_then(|i| i.list_profiles().ok())
                .and_then(|list| {
                    list.into_iter()
                        .find(|item| item.id == profile_id)
                        .map(|item| item.name)
                });
            (
                AppUiAction::OpenSftpPath {
                    profile_id: profile_id.clone(),
                    path: path.clone(),
                },
                AppActionCardKind::SftpPath,
                format!("Open SFTP {}", profile_name.unwrap_or(profile_id)),
                Some(path),
            )
        }
        "hostTool" => {
            let mut missing = Vec::new();
            if args.profile_id.is_none() {
                missing.push("profileId");
            }
            if args.host_tool.is_none() {
                missing.push("hostTool");
            }
            if !missing.is_empty() {
                return Err(format_missing_fields_error(
                    "app_navigate target 'hostTool'",
                    &missing,
                    None,
                ));
            }
            let profile_id = args.profile_id.unwrap();
            let tool = args.host_tool.unwrap();
            super::session::validate_identifier(&profile_id, "profileId")?;
            validate_allowed(
                &tool,
                &["overview", "portForward", "agentSecurity"],
                "hostTool",
            )?;
            let profile_name = if let Some(inspector) = inspector {
                match inspector.list_profiles() {
                    Ok(profiles) => {
                        let found = profiles.into_iter().find(|item| item.id == profile_id);
                        match found {
                            Some(item) => Some(item.name),
                            None => {
                                return Err(format!(
                                    "Unknown profileId '{profile_id}' for hostTool navigation"
                                ));
                            }
                        }
                    }
                    Err(_) => None,
                }
            } else {
                None
            };
            let card_title = if tool == "agentSecurity" {
                match profile_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(name) => {
                        let bounded = truncate_utf8_bytes(name, 120);
                        format!("Open Agent Security ({bounded})")
                    }
                    None => "Open Agent Security".into(),
                }
            } else {
                format!("Open host tool ({tool})")
            };
            (
                AppUiAction::OpenHostTool {
                    profile_id: profile_id.clone(),
                    tool: tool.clone(),
                },
                AppActionCardKind::HostTool,
                card_title,
                Some(profile_id),
            )
        }
        "agentSession" => {
            let agent_session_id = args
                .agent_session_id
                .ok_or("app_navigate target 'agentSession' requires 'agentSessionId'")?;
            super::session::validate_identifier(&agent_session_id, "agentSessionId")?;
            (
                AppUiAction::OpenAgentSession {
                    agent_session_id: agent_session_id.clone(),
                },
                AppActionCardKind::AgentSession,
                "Open AI session".into(),
                Some(agent_session_id),
            )
        }
        other => return Err(format!("Unsupported app_navigate target: {other}")),
    };

    let action_id = format!("app-act-{}", Uuid::new_v4());
    let card_id = format!("app-card-{}", Uuid::new_v4());
    let summary = match &subtitle {
        Some(sub) => format!("Dispatched UI navigation: {title} ({sub})"),
        None => format!("Dispatched UI navigation: {title}"),
    };
    Ok(AppControlExecution {
        summary,
        data: json!({
            "actionId": action_id,
            "cardId": card_id,
            "cardKind": card_kind,
            "title": title,
            "subtitle": subtitle,
            "action": action,
        }),
        extra_payloads: vec![
            AgentSessionEventPayload::AppActionCard {
                card_id,
                call_id: call_id.into(),
                kind: card_kind,
                title,
                subtitle,
                action: action.clone(),
            },
            AgentSessionEventPayload::AppActionDispatched {
                action_id,
                call_id: call_id.into(),
                action,
                requires_focus: true,
            },
        ],
    })
}

fn execute_propose_action(
    call_id: &str,
    arguments: Value,
    inspector: Option<&dyn AppWorkspaceInspector>,
) -> Result<AppControlExecution, String> {
    let args: AppProposeActionArguments = serde_json::from_value(arguments)
        .map_err(|e| format!("Invalid app_propose_action arguments: {e}"))?;
    let summary = args.summary.trim().to_string();
    if summary.is_empty() || summary.len() > MAX_SUMMARY_BYTES {
        return Err("app_propose_action summary must be 1..=512 bytes".into());
    }
    ensure_secret_free("summary", &summary)?;

    let (normalized_draft, card_title, card_subtitle) = match args.kind {
        AppProposalKind::ConnectionProfile => {
            let mut draft: ConnectionProfileDraft =
                serde_json::from_value(args.draft).map_err(|e| {
                    format!(
                        "Invalid connectionProfile draft (credentials/secrets and non-profile fields are forbidden): {e}. app_propose_action(connectionProfile) only creates a new unsaved connection and cannot edit existing connections or change sandbox/workspace settings. To direct the user to a saved connection's security settings, call app_navigate(target=\"hostTool\", hostTool=\"agentSecurity\", profileId=...) or explain the steps in chat."
                    )
                })?;
            draft.host = draft.host.trim().to_string();
            if draft.host.is_empty() || draft.host.len() > 255 {
                return Err("connectionProfile draft requires a valid host".into());
            }
            if let Some(port) = draft.port {
                if port == 0 {
                    return Err("connectionProfile draft port must be between 1 and 65535".into());
                }
            }
            if let Some(notes) = draft.notes.as_deref() {
                if notes.len() > MAX_NOTES_BYTES {
                    return Err(format!(
                        "connectionProfile draft notes exceed {MAX_NOTES_BYTES} bytes; keep notes to a short factual server label and write instructions or policy requests in chat"
                    ));
                }
                ensure_secret_free("notes", notes)?;
            }
            ensure_secret_free("host", &draft.host)?;
            if let Some(name) = draft.name.as_deref() {
                ensure_secret_free("name", name)?;
            }
            if let Some(username) = draft.username.as_deref() {
                ensure_secret_free("username", username)?;
            }
            if let Some(group) = draft.group.as_deref() {
                ensure_secret_free("group", group)?;
            }
            draft.tags = draft
                .tags
                .into_iter()
                .map(|tag| tag.trim().to_string())
                .filter(|tag| !tag.is_empty())
                .take(MAX_TAGS)
                .collect();
            for tag in &draft.tags {
                ensure_secret_free("tags", tag)?;
            }
            if let Some(inspector) = inspector {
                if let Ok(profiles) = inspector.list_profiles() {
                    let target_port = draft.port.unwrap_or(22);
                    let target_host = draft.host.to_ascii_lowercase();
                    let target_user = draft.username.as_deref().map(str::trim).unwrap_or("");
                    if let Some(existing) = profiles.iter().find(|p| {
                        p.host.trim().to_ascii_lowercase() == target_host
                            && p.port == target_port
                            && (target_user.is_empty() || p.username.trim() == target_user)
                    }) {
                        return Err(format!(
                            "A saved connection profile ('{}', profileId='{}') already exists for {}@{}:{}. app_propose_action(connectionProfile) only creates new profiles and cannot edit existing connections or change sandbox/workspace settings. To direct the user to Agent Security settings for this connection, call app_navigate(target=\"hostTool\", hostTool=\"agentSecurity\", profileId=\"{}\") or explain the steps in chat.",
                            existing.name,
                            existing.id,
                            existing.username,
                            existing.host,
                            existing.port,
                            existing.id,
                        ));
                    }
                }
            }
            let display = draft.name.clone().unwrap_or_else(|| draft.host.clone());
            let subtitle = format!(
                "{}{}:{}",
                draft
                    .username
                    .as_deref()
                    .filter(|u| !u.trim().is_empty())
                    .map(|u| format!("{u}@"))
                    .unwrap_or_default(),
                draft.host,
                draft.port.unwrap_or(22)
            );
            let value = serde_json::to_value(&draft)
                .map_err(|e| format!("Failed to serialize connectionProfile draft: {e}"))?;
            (
                value,
                format!("Connection draft: {display}"),
                Some(subtitle),
            )
        }
        AppProposalKind::PortForward => {
            let mut draft: PortForwardDraft = serde_json::from_value(args.draft)
                .map_err(|e| format!("Invalid portForward draft: {e}"))?;
            super::session::validate_identifier(&draft.profile_id, "profileId")?;
            draft.name = draft.name.trim().to_string();
            if draft.name.is_empty() || draft.name.len() > 128 {
                return Err("portForward draft requires a non-empty name".into());
            }
            ensure_secret_free("name", &draft.name)?;
            validate_allowed(&draft.kind, &["local", "remote", "dynamic"], "kind")?;
            if draft.local_port == 0 {
                return Err("portForward draft localPort must be between 1 and 65535".into());
            }
            if draft.kind != "dynamic" {
                let remote_host = draft
                    .remote_host
                    .as_deref()
                    .map(str::trim)
                    .filter(|h| !h.is_empty())
                    .unwrap_or("127.0.0.1")
                    .to_string();
                ensure_secret_free("remoteHost", &remote_host)?;
                if draft.kind == "remote"
                    && !matches!(remote_host.as_str(), "127.0.0.1" | "localhost" | "::1")
                {
                    return Err(
                        "remote portForward draft remoteHost must be a loopback address (127.0.0.1, localhost, ::1)"
                            .into(),
                    );
                }
                let remote_port = draft
                    .remote_port
                    .filter(|&port| port > 0)
                    .ok_or("portForward draft requires remotePort between 1 and 65535")?;
                draft.remote_host = Some(remote_host);
                draft.remote_port = Some(remote_port);
            }
            if let Some(inspector) = inspector {
                if let Ok(profiles) = inspector.list_profiles() {
                    if !profiles.iter().any(|p| p.id == draft.profile_id) {
                        return Err(format!(
                            "Unknown profileId '{}' for portForward draft",
                            draft.profile_id
                        ));
                    }
                }
            }
            let subtitle = if draft.kind == "dynamic" {
                format!("SOCKS5 :{}", draft.local_port)
            } else {
                format!(
                    "{} :{} -> {}:{}",
                    draft.kind,
                    draft.local_port,
                    draft.remote_host.as_deref().unwrap_or("127.0.0.1"),
                    draft.remote_port.unwrap_or(0)
                )
            };
            let title = format!("Port-forward draft: {}", draft.name);
            let value = serde_json::to_value(&draft)
                .map_err(|e| format!("Failed to serialize portForward draft: {e}"))?;
            (value, title, Some(subtitle))
        }
        AppProposalKind::AiProviderRoute => {
            let mut draft: AiProviderRouteDraft =
                serde_json::from_value(args.draft).map_err(|e| {
                    format!(
                        "Invalid aiProviderRoute draft (credentials/secrets and unknown fields are forbidden): {e}"
                    )
                })?;
            if let Some(route_id) = draft.route_id.as_mut() {
                let trimmed = route_id.trim().to_string();
                if trimmed.is_empty() {
                    draft.route_id = None;
                } else {
                    super::session::validate_identifier(&trimmed, "routeId")?;
                    ensure_secret_free("routeId", &trimmed)?;
                    *route_id = trimmed;
                }
            }
            if let Some(preset) = draft.preset.as_mut() {
                let trimmed = preset.trim().to_string();
                validate_allowed(&trimmed, ALLOWED_AI_PROVIDER_PRESETS, "preset")?;
                *preset = trimmed;
            }
            if draft.route_id.is_none() && draft.preset.is_none() {
                return Err(
                    "aiProviderRoute draft requires either 'preset' (to add a provider) or 'routeId' (to edit an existing route)".into(),
                );
            }
            if let Some(name) = draft.name.as_mut() {
                let trimmed = name.trim().to_string();
                if trimmed.is_empty() || trimmed.len() > 128 {
                    return Err("aiProviderRoute draft name must be 1..=128 bytes".into());
                }
                ensure_secret_free("name", &trimmed)?;
                *name = trimmed;
            }
            if let Some(base_url) = draft.base_url.as_mut() {
                let trimmed = base_url.trim().to_string();
                if trimmed.is_empty() || trimmed.len() > 512 {
                    return Err("aiProviderRoute draft baseUrl must be 1..=512 bytes".into());
                }
                ensure_secret_free("baseUrl", &trimmed)?;
                let parsed = reqwest::Url::parse(&trimmed)
                    .map_err(|_| "aiProviderRoute draft baseUrl is invalid".to_string())?;
                if !parsed.username().is_empty() || parsed.password().is_some() {
                    return Err(
                        "aiProviderRoute draft baseUrl cannot contain embedded credentials".into(),
                    );
                }
                let loopback = matches!(
                    parsed.host_str(),
                    Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
                );
                if parsed.scheme() != "https" && !(parsed.scheme() == "http" && loopback) {
                    return Err(
                        "aiProviderRoute draft baseUrl must use HTTPS (HTTP is allowed only for localhost)"
                            .into(),
                    );
                }
                *base_url = trimmed;
            }
            if let Some(model) = draft.model.as_mut() {
                let trimmed = model.trim().to_string();
                if trimmed.is_empty() || trimmed.len() > 256 {
                    return Err("aiProviderRoute draft model must be 1..=256 bytes".into());
                }
                ensure_secret_free("model", &trimmed)?;
                *model = trimmed;
            }
            if draft.models.len() > MAX_DRAFT_MODELS {
                return Err(format!(
                    "aiProviderRoute draft supports at most {MAX_DRAFT_MODELS} models"
                ));
            }
            let mut seen_models = std::collections::HashSet::new();
            for model in &mut draft.models {
                model.id = model.id.trim().to_string();
                if model.id.is_empty() || model.id.len() > 256 {
                    return Err("aiProviderRoute draft model id must be 1..=256 bytes".into());
                }
                if !seen_models.insert(model.id.clone()) {
                    return Err(format!(
                        "aiProviderRoute draft contains duplicate model '{}'",
                        model.id
                    ));
                }
                ensure_secret_free("models.id", &model.id)?;
                if let Some(display_name) = model.display_name.as_mut() {
                    let trimmed = display_name.trim().to_string();
                    if trimmed.is_empty() || trimmed.len() > 128 {
                        return Err(
                            "aiProviderRoute draft model displayName must be 1..=128 bytes".into(),
                        );
                    }
                    ensure_secret_free("models.displayName", &trimmed)?;
                    *display_name = trimmed;
                }
                for (field, value) in [
                    ("contextWindow", model.context_window),
                    ("maxOutputTokens", model.max_output_tokens),
                    ("requestOutputTokens", model.request_output_tokens),
                ] {
                    if let Some(tokens) = value {
                        if tokens == 0 || tokens > 9_007_199_254_740_991 {
                            return Err(format!(
                                "aiProviderRoute draft {field} must be a positive exact integer"
                            ));
                        }
                    }
                }
                if let (Some(req), Some(max)) =
                    (model.request_output_tokens, model.max_output_tokens)
                {
                    if req > max {
                        return Err(
                            "aiProviderRoute draft requestOutputTokens cannot exceed maxOutputTokens"
                                .into(),
                        );
                    }
                }
            }
            let existing_route =
                if let (Some(route_id), Some(inspector)) = (draft.route_id.as_deref(), inspector) {
                    let routes = inspector.list_ai_routes()?;
                    let Some(found) = routes.into_iter().find(|route| route.id == route_id) else {
                        return Err(format!(
                            "Unknown routeId '{route_id}' for aiProviderRoute draft"
                        ));
                    };
                    Some(found)
                } else {
                    None
                };
            let display = draft
                .name
                .clone()
                .or_else(|| existing_route.as_ref().map(|r| r.display_name.clone()))
                .or_else(|| draft.preset.clone())
                .unwrap_or_else(|| "AI Provider".into());
            let subtitle = draft
                .model
                .clone()
                .or_else(|| draft.base_url.clone())
                .or_else(|| existing_route.and_then(|r| r.default_model));
            let title = if draft.route_id.is_some() {
                format!("AI provider update: {display}")
            } else {
                format!("AI provider draft: {display}")
            };
            let value = serde_json::to_value(&draft)
                .map_err(|e| format!("Failed to serialize aiProviderRoute draft: {e}"))?;
            (value, title, subtitle)
        }
    };

    let proposal_id = format!("app-prop-{}", Uuid::new_v4());
    let action_id = format!("app-act-{}", Uuid::new_v4());
    let card_id = format!("app-card-{}", Uuid::new_v4());
    let action = AppUiAction::OpenProposalDraft {
        proposal_id: proposal_id.clone(),
        kind: args.kind,
        draft: normalized_draft.clone(),
    };

    Ok(AppControlExecution {
        summary: format!(
            "Prepared draft for explicit user review and opened the confirmation form: {summary}"
        ),
        data: json!({
            "proposalId": proposal_id,
            "actionId": action_id,
            "cardId": card_id,
            "kind": args.kind,
            "summary": summary,
            "title": card_title,
            "subtitle": card_subtitle,
            "action": action,
        }),
        extra_payloads: vec![
            AgentSessionEventPayload::AppActionProposalRequested {
                proposal_id,
                call_id: call_id.into(),
                kind: args.kind,
                summary,
                draft: normalized_draft,
            },
            AgentSessionEventPayload::AppActionCard {
                card_id,
                call_id: call_id.into(),
                kind: AppActionCardKind::ProposalDraft,
                title: card_title,
                subtitle: card_subtitle,
                action: action.clone(),
            },
            AgentSessionEventPayload::AppActionDispatched {
                action_id,
                call_id: call_id.into(),
                action,
                requires_focus: true,
            },
        ],
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppConfigureAiArguments {
    action: String,
    #[serde(default)]
    profile: Option<String>,
    #[serde(default)]
    default_model: Option<String>,
    #[serde(default)]
    models: Vec<crate::llm::catalog::CatalogOverrideModelInput>,
    #[serde(default)]
    route_id: Option<String>,
    #[serde(default)]
    model_id: Option<String>,
    #[serde(default)]
    reasoning_effort: Option<String>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    context_window: Option<u64>,
    #[serde(default)]
    max_output_tokens: Option<u64>,
    #[serde(default)]
    request_output_tokens: Option<u64>,
    #[serde(default)]
    tool_calling: Option<crate::llm::catalog::Support>,
    #[serde(default)]
    image_input: Option<crate::llm::catalog::Support>,
}

fn validate_optional_token_bounds(
    context_window: Option<u64>,
    max_output_tokens: Option<u64>,
    request_output_tokens: Option<u64>,
) -> Result<(), String> {
    for (field, value) in [
        ("contextWindow", context_window),
        ("maxOutputTokens", max_output_tokens),
        ("requestOutputTokens", request_output_tokens),
    ] {
        if let Some(tokens) = value {
            if tokens == 0 || tokens > 9_007_199_254_740_991 {
                return Err(format!(
                    "app_configure_ai {field} must be a positive exact integer"
                ));
            }
        }
    }
    if let (Some(max_out), Some(ctx)) = (max_output_tokens, context_window) {
        if max_out > ctx {
            return Err("app_configure_ai maxOutputTokens cannot exceed contextWindow".into());
        }
    }
    if let (Some(req_out), Some(max_out)) = (request_output_tokens, max_output_tokens) {
        if req_out > max_out {
            return Err(
                "app_configure_ai requestOutputTokens cannot exceed maxOutputTokens".into(),
            );
        }
    }
    Ok(())
}

fn execute_configure_ai(
    ctx: AppControlCallContext<'_>,
    arguments: Value,
) -> Result<AppControlExecution, String> {
    if ctx.permission_mode == AgentSessionPermissionMode::Plan {
        return Err(
            "APP_ACTION_PLAN_MODE_FORBIDDEN: app_configure_ai cannot change AI model configuration in Plan mode"
                .into(),
        );
    }
    let args: AppConfigureAiArguments = serde_json::from_value(arguments).map_err(|e| {
        format!(
            "Invalid app_configure_ai arguments (credentials, baseUrl, and unknown fields are forbidden): {e}"
        )
    })?;
    let Some(inspector) = ctx.inspector else {
        return Err("APP_CONFIGURE_AI_UNAVAILABLE: workspace inspector is not configured".into());
    };

    match args.action.as_str() {
        "updateCatalog" => {
            let profile = args
                .profile
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .ok_or("app_configure_ai updateCatalog requires 'profile'")?
                .to_string();
            validate_allowed(&profile, ALLOWED_CATALOG_OVERRIDE_PROFILES, "profile")?;
            if !crate::llm::catalog::is_curated_static_profile(&profile) {
                return Err(format!(
                    "Profile '{profile}' does not support static catalog overrides"
                ));
            }
            let default_model = match args.default_model {
                Some(raw) => {
                    let trimmed = raw.trim().to_string();
                    if trimmed.is_empty() || trimmed.len() > 256 {
                        return Err("app_configure_ai defaultModel must be 1..=256 bytes".into());
                    }
                    ensure_secret_free("defaultModel", &trimmed)?;
                    Some(trimmed)
                }
                None => None,
            };
            if args.models.len() > MAX_DRAFT_MODELS {
                return Err(format!(
                    "app_configure_ai updateCatalog supports at most {MAX_DRAFT_MODELS} models"
                ));
            }
            if default_model.is_none() && args.models.is_empty() {
                return Err(
                    "app_configure_ai updateCatalog requires defaultModel or at least one model entry"
                        .into(),
                );
            }
            let mut models = args.models;
            let mut seen = std::collections::HashSet::new();
            for model in &mut models {
                model.id = model.id.trim().to_string();
                if model.id.is_empty() || model.id.len() > 256 {
                    return Err("app_configure_ai model id must be 1..=256 bytes".into());
                }
                if !seen.insert(model.id.clone()) {
                    return Err(format!(
                        "app_configure_ai contains duplicate model '{}'",
                        model.id
                    ));
                }
                ensure_secret_free("models.id", &model.id)?;
                if let Some(display_name) = model.display_name.as_mut() {
                    let trimmed = display_name.trim().to_string();
                    if trimmed.is_empty() || trimmed.len() > 128 {
                        return Err(
                            "app_configure_ai model displayName must be 1..=128 bytes".into()
                        );
                    }
                    ensure_secret_free("models.displayName", &trimmed)?;
                    *display_name = trimmed;
                }
                validate_optional_token_bounds(
                    model.context_window,
                    model.max_output_tokens,
                    model.request_output_tokens,
                )?;
            }
            let model_ids: Vec<String> = models.iter().map(|m| m.id.clone()).collect();
            let input = crate::llm::catalog::CatalogOverrideApplyInput {
                profile: profile.clone(),
                default_model: default_model.clone(),
                models,
            };
            let snapshot = inspector.apply_catalog_override(ctx.session_id, input)?;
            Ok(AppControlExecution {
                summary: format!(
                    "Updated default model catalog for '{}' ({} model override(s))",
                    profile,
                    model_ids.len()
                ),
                data: json!({
                    "action": "updateCatalog",
                    "profile": profile,
                    "defaultModel": default_model,
                    "updatedModels": model_ids,
                    "configPath": snapshot.config_path,
                    "hasOverrides": snapshot.has_overrides,
                    "overrideModelCount": snapshot.override_model_count,
                }),
                extra_payloads: Vec::new(),
            })
        }
        "resetCatalog" => {
            let snapshot = inspector.reset_catalog_overrides(ctx.session_id)?;
            Ok(AppControlExecution {
                summary: "Restored built-in default model catalog in models.json".into(),
                data: json!({
                    "action": "resetCatalog",
                    "configPath": snapshot.config_path,
                    "hasOverrides": snapshot.has_overrides,
                    "overrideModelCount": snapshot.override_model_count,
                }),
                extra_payloads: Vec::new(),
            })
        }
        "updateRouteModel" => {
            let (route_id, model_id) =
                require_configure_ai_route_and_model("updateRouteModel", &args)?;
            super::session::validate_identifier(&route_id, "routeId")?;
            ensure_secret_free("routeId", &route_id)?;
            if model_id.len() > 256 {
                return Err("app_configure_ai modelId must be 1..=256 bytes".into());
            }
            ensure_secret_free("modelId", &model_id)?;
            let display_name = match args.display_name {
                Some(raw) => {
                    let trimmed = raw.trim().to_string();
                    if trimmed.is_empty() || trimmed.len() > 128 {
                        return Err("app_configure_ai displayName must be 1..=128 bytes".into());
                    }
                    ensure_secret_free("displayName", &trimmed)?;
                    Some(trimmed)
                }
                None => None,
            };
            validate_optional_token_bounds(
                args.context_window,
                args.max_output_tokens,
                args.request_output_tokens,
            )?;
            let patch = crate::llm::catalog::ModelOverridePatch {
                display_name,
                context_window: args.context_window,
                max_output_tokens: args.max_output_tokens,
                request_output_tokens: args.request_output_tokens,
                tool_calling: args.tool_calling,
                image_input: args.image_input,
            };
            if patch.display_name.is_none()
                && patch.context_window.is_none()
                && patch.max_output_tokens.is_none()
                && patch.request_output_tokens.is_none()
                && patch.tool_calling.is_none()
                && patch.image_input.is_none()
            {
                return Err(
                    "app_configure_ai updateRouteModel requires at least one model property to change"
                        .into(),
                );
            }
            let (before, after) =
                inspector.update_route_model(ctx.session_id, &route_id, &model_id, &patch)?;
            Ok(AppControlExecution {
                summary: format!(
                    "Updated model '{}' on route '{}' (context {} -> {}, maxOutput {} -> {})",
                    model_id,
                    route_id,
                    before.context_window,
                    after.context_window,
                    before.max_output_tokens,
                    after.max_output_tokens,
                ),
                data: json!({
                    "action": "updateRouteModel",
                    "routeId": route_id,
                    "modelId": model_id,
                    "before": {
                        "contextWindow": before.context_window,
                        "maxOutputTokens": before.max_output_tokens,
                        "requestOutputTokens": before.request_output_tokens,
                        "imageInput": before.image_input,
                    },
                    "after": {
                        "contextWindow": after.context_window,
                        "maxOutputTokens": after.max_output_tokens,
                        "requestOutputTokens": after.request_output_tokens,
                        "effectiveOutputBudget": after.output_token_budget(),
                        "imageInput": after.image_input,
                    },
                }),
                extra_payloads: Vec::new(),
            })
        }
        "setDefaultModel" => {
            let (route_id, model_id) =
                require_configure_ai_route_and_model("setDefaultModel", &args)?;
            super::session::validate_identifier(&route_id, "routeId")?;
            ensure_secret_free("routeId", &route_id)?;
            if model_id.len() > 256 {
                return Err("app_configure_ai modelId must be 1..=256 bytes".into());
            }
            ensure_secret_free("modelId", &model_id)?;
            let scope = args.scope.as_deref().unwrap_or("global");
            validate_allowed(scope, &["global", "route"], "scope")?;
            let reasoning_effort = args
                .reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty() && *v != "default")
                .map(str::to_string);
            if let Some(ref effort) = reasoning_effort {
                ensure_secret_free("reasoningEffort", effort)?;
            }
            let selection = inspector.set_default_model(
                &route_id,
                &model_id,
                reasoning_effort,
                scope == "global",
            )?;
            Ok(AppControlExecution {
                summary: format!(
                    "Set {} default model to '{}' on route '{}'",
                    scope, selection.model_id, selection.route_id
                ),
                data: json!({
                    "action": "setDefaultModel",
                    "scope": scope,
                    "selection": selection,
                }),
                extra_payloads: Vec::new(),
            })
        }
        "switchSessionModel" => {
            let (route_id, model_id) =
                require_configure_ai_route_and_model("switchSessionModel", &args)?;
            super::session::validate_identifier(&route_id, "routeId")?;
            ensure_secret_free("routeId", &route_id)?;
            if model_id.len() > 256 {
                return Err("app_configure_ai modelId must be 1..=256 bytes".into());
            }
            ensure_secret_free("modelId", &model_id)?;
            let reasoning_effort = args
                .reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty() && *v != "default")
                .map(str::to_string);
            if let Some(ref effort) = reasoning_effort {
                ensure_secret_free("reasoningEffort", effort)?;
            }
            let selection = inspector.switch_session_model(
                ctx.session_id,
                &route_id,
                &model_id,
                reasoning_effort,
            )?;
            Ok(AppControlExecution {
                summary: format!(
                    "Switched current session model to '{}' on route '{}'",
                    selection.model_id, selection.route_id
                ),
                data: json!({
                    "action": "switchSessionModel",
                    "selection": selection,
                }),
                extra_payloads: Vec::new(),
            })
        }
        other => Err(format!("Unsupported app_configure_ai action: {other}")),
    }
}

fn execute_terminal(
    call_id: &str,
    arguments: Value,
    inspector: Option<&dyn AppWorkspaceInspector>,
) -> Result<AppControlExecution, String> {
    let args: AppTerminalArguments = serde_json::from_value(arguments)
        .map_err(|e| format!("Invalid app_terminal arguments: {e}"))?;
    let explanation = args.explanation.trim().to_string();
    if explanation.is_empty() || explanation.len() > MAX_SUMMARY_BYTES {
        return Err("app_terminal explanation must be 1..=512 bytes".into());
    }
    ensure_secret_free("explanation", &explanation)?;

    let (action, title, subtitle) = match args.action.as_str() {
        "openProfile" => {
            let profile_id = args
                .profile_id
                .ok_or("app_terminal action 'openProfile' requires 'profileId'")?;
            super::session::validate_identifier(&profile_id, "profileId")?;
            let initial_directory = match args.initial_directory {
                Some(raw) => {
                    let trimmed = raw.trim().to_string();
                    if trimmed.is_empty()
                        || trimmed.len() > MAX_PATH_BYTES
                        || trimmed.contains('\0')
                    {
                        return Err("Invalid initialDirectory".into());
                    }
                    ensure_secret_free("initialDirectory", &trimmed)?;
                    Some(trimmed)
                }
                None => None,
            };
            let profile_label = if let Some(inspector) = inspector {
                let profiles = inspector.list_profiles()?;
                let found = profiles
                    .into_iter()
                    .find(|item| item.id == profile_id)
                    .ok_or_else(|| format!("Unknown profileId '{profile_id}'"))?;
                format!(
                    "{} ({}@{}:{})",
                    found.name, found.username, found.host, found.port
                )
            } else {
                profile_id.clone()
            };
            (
                AppUiAction::ConnectTerminalProfile {
                    profile_id,
                    initial_directory: initial_directory.clone(),
                },
                "Connect SSH terminal".into(),
                Some(profile_label),
            )
        }
        "openLocal" => (
            AppUiAction::OpenLocalTerminal,
            "Open local terminal".into(),
            Some(explanation.clone()),
        ),
        "focus" => {
            let terminal_session_id = args
                .terminal_session_id
                .ok_or("app_terminal action 'focus' requires 'terminalSessionId'")?;
            super::session::validate_identifier(&terminal_session_id, "terminalSessionId")?;
            let subtitle = inspector
                .and_then(|i| i.list_terminals().ok())
                .and_then(|list| {
                    list.into_iter()
                        .find(|item| item.session_id == terminal_session_id)
                        .map(|item| item.title)
                })
                .or_else(|| Some(terminal_session_id.clone()));
            (
                AppUiAction::FocusTerminal {
                    terminal_session_id,
                },
                "Focus terminal".into(),
                subtitle,
            )
        }
        other => return Err(format!("Unsupported app_terminal action: {other}")),
    };

    let action_id = format!("app-act-{}", Uuid::new_v4());
    let card_id = format!("app-card-{}", Uuid::new_v4());
    let summary = match &subtitle {
        Some(sub) => format!("Dispatched terminal action: {title} ({sub})"),
        None => format!("Dispatched terminal action: {title}"),
    };
    Ok(AppControlExecution {
        summary,
        data: json!({
            "actionId": action_id,
            "cardId": card_id,
            "cardKind": AppActionCardKind::Terminal,
            "title": title,
            "subtitle": subtitle,
            "action": action,
        }),
        extra_payloads: vec![
            AgentSessionEventPayload::AppActionCard {
                card_id,
                call_id: call_id.into(),
                kind: AppActionCardKind::Terminal,
                title,
                subtitle,
                action: action.clone(),
            },
            AgentSessionEventPayload::AppActionDispatched {
                action_id,
                call_id: call_id.into(),
                action,
                requires_focus: true,
            },
        ],
    })
}

fn execute_session(
    ctx: AppControlCallContext<'_>,
    arguments: Value,
) -> Result<AppControlExecution, String> {
    let args: AppSessionArguments = serde_json::from_value(arguments)
        .map_err(|e| format!("Invalid app_session arguments: {e}"))?;
    let explanation = args.explanation.trim().to_string();
    if explanation.is_empty() || explanation.len() > MAX_SUMMARY_BYTES {
        return Err("app_session explanation must be 1..=512 bytes".into());
    }
    ensure_secret_free("explanation", &explanation)?;

    match args.action.as_str() {
        "create" => {
            if ctx.permission_mode == AgentSessionPermissionMode::Plan {
                return Err(
                    "APP_ACTION_APPROVAL_REQUIRED: creating new AI sessions is disabled in Plan mode"
                        .into(),
                );
            }
            ensure_not_recursive_orchestrator(ctx.sessions, ctx.session_id, "create")?;
            if ctx.sessions_created_in_turn >= MAX_APP_SESSIONS_PER_TURN {
                return Err(format!(
                    "APP_ACTION_RATE_LIMITED: at most {MAX_APP_SESSIONS_PER_TURN} independent AI sessions can be created per turn"
                ));
            }
            let title = match args.title {
                Some(raw) => {
                    let trimmed = raw.trim().to_string();
                    if trimmed.is_empty() || trimmed.len() > MAX_TITLE_BYTES {
                        return Err("app_session title must be 1..=120 bytes".into());
                    }
                    ensure_secret_free("title", &trimmed)?;
                    Some(trimmed)
                }
                None => None,
            };
            let prompt = match args.prompt {
                Some(raw) => {
                    let trimmed = raw.trim().to_string();
                    if trimmed.is_empty() || trimmed.len() > MAX_PROMPT_BYTES {
                        return Err("app_session prompt must be 1..=8192 bytes".into());
                    }
                    ensure_secret_free("prompt", &trimmed)?;
                    Some(trimmed)
                }
                None => None,
            };
            if let Some(profile_id) = args.profile_id.as_deref() {
                super::session::validate_identifier(profile_id, "profileId")?;
            }
            if let Some(terminal_id) = args.terminal_session_id.as_deref() {
                super::session::validate_identifier(terminal_id, "terminalSessionId")?;
            }
            let coordinator = ctx
                .coordinator
                .ok_or("APP_SESSION_UNAVAILABLE: session coordinator is not configured")?;
            let requested_auto_start = args.auto_start.unwrap_or(true);
            let requires_manual_start = requested_auto_start
                && matches!(
                    ctx.permission_mode,
                    AgentSessionPermissionMode::Plan | AgentSessionPermissionMode::RequestApproval
                );
            let effective_auto_start = requested_auto_start && !requires_manual_start;
            let created = coordinator.create_root_session(
                ctx.session_id,
                AppCreateSessionRequest {
                    title,
                    prompt,
                    profile_id: args.profile_id,
                    terminal_session_id: args.terminal_session_id,
                    auto_start: effective_auto_start,
                },
            )?;
            let action = AppUiAction::OpenAgentSession {
                agent_session_id: created.session_id.clone(),
            };
            let card_id = format!("app-card-{}", Uuid::new_v4());
            let mut extra_payloads = vec![AgentSessionEventPayload::AppActionCard {
                card_id: card_id.clone(),
                call_id: ctx.call_id.into(),
                kind: AppActionCardKind::AgentSession,
                title: created.title.clone(),
                subtitle: created.target_label.clone(),
                action: action.clone(),
            }];
            let focus_new = args.focus_new_session.unwrap_or(false);
            let mut action_id = None;
            if focus_new {
                let id = format!("app-act-{}", Uuid::new_v4());
                extra_payloads.push(AgentSessionEventPayload::AppActionDispatched {
                    action_id: id.clone(),
                    call_id: ctx.call_id.into(),
                    action: action.clone(),
                    requires_focus: true,
                });
                action_id = Some(id);
            }
            let summary = if created.started {
                format!(
                    "Created and started independent AI session '{}' ({})",
                    created.title, created.session_id
                )
            } else if requires_manual_start && created.prompt_queued {
                format!(
                    "Created independent AI session '{}' ({}) with queued prompt awaiting user start (requestApproval mode)",
                    created.title, created.session_id
                )
            } else {
                format!(
                    "Created independent AI session '{}' ({})",
                    created.title, created.session_id
                )
            };
            Ok(AppControlExecution {
                summary,
                data: json!({
                    "sessionAction": "create",
                    "sessionId": created.session_id,
                    "title": created.title,
                    "started": created.started,
                    "promptQueued": created.prompt_queued,
                    "requiresManualStart": requires_manual_start,
                    "focused": focus_new,
                    "cardId": card_id,
                    "actionId": action_id,
                    "action": action,
                }),
                extra_payloads,
            })
        }
        "open" => {
            let target_session_id = args
                .target_session_id
                .ok_or("app_session action 'open' requires 'targetSessionId'")?;
            super::session::validate_identifier(&target_session_id, "targetSessionId")?;
            let action = AppUiAction::OpenAgentSession {
                agent_session_id: target_session_id.clone(),
            };
            let card_id = format!("app-card-{}", Uuid::new_v4());
            let action_id = format!("app-act-{}", Uuid::new_v4());
            Ok(AppControlExecution {
                summary: format!("Opened AI session {target_session_id}"),
                data: json!({
                    "sessionAction": "open",
                    "sessionId": target_session_id,
                    "cardId": card_id,
                    "actionId": action_id,
                    "action": action,
                }),
                extra_payloads: vec![
                    AgentSessionEventPayload::AppActionCard {
                        card_id,
                        call_id: ctx.call_id.into(),
                        kind: AppActionCardKind::AgentSession,
                        title: "Open AI session".into(),
                        subtitle: Some(target_session_id),
                        action: action.clone(),
                    },
                    AgentSessionEventPayload::AppActionDispatched {
                        action_id,
                        call_id: ctx.call_id.into(),
                        action,
                        requires_focus: true,
                    },
                ],
            })
        }
        "sendPrompt" => {
            ensure_not_recursive_orchestrator(ctx.sessions, ctx.session_id, "sendPrompt")?;
            if matches!(
                ctx.permission_mode,
                AgentSessionPermissionMode::Plan | AgentSessionPermissionMode::RequestApproval
            ) {
                return Err(
                    "APP_ACTION_APPROVAL_REQUIRED: cross-session sendPrompt is disabled in plan and requestApproval modes; open the target session for the user instead"
                        .into(),
                );
            }
            let mut missing = Vec::new();
            if args.target_session_id.is_none() {
                missing.push("targetSessionId");
            }
            if args.prompt.is_none() {
                missing.push("prompt");
            }
            if !missing.is_empty() {
                return Err(format_missing_fields_error(
                    "app_session action 'sendPrompt'",
                    &missing,
                    None,
                ));
            }
            let target_session_id = args.target_session_id.unwrap();
            super::session::validate_identifier(&target_session_id, "targetSessionId")?;
            if target_session_id == ctx.session_id {
                return Err(
                    "APP_ACTION_INVALID_TARGET: cannot sendPrompt to the current active session"
                        .into(),
                );
            }
            let prompt = args.prompt.unwrap().trim().to_string();
            if prompt.is_empty() || prompt.len() > MAX_PROMPT_BYTES {
                return Err("app_session prompt must be 1..=8192 bytes".into());
            }
            ensure_secret_free("prompt", &prompt)?;
            let coordinator = ctx
                .coordinator
                .ok_or("APP_SESSION_UNAVAILABLE: session coordinator is not configured")?;
            let outcome = coordinator.send_prompt_to_root_session(
                ctx.session_id,
                &target_session_id,
                prompt,
            )?;
            let action = AppUiAction::OpenAgentSession {
                agent_session_id: outcome.session_id.clone(),
            };
            let card_id = format!("app-card-{}", Uuid::new_v4());
            Ok(AppControlExecution {
                summary: format!(
                    "Queued prompt on AI session '{}' ({})",
                    outcome.title, outcome.session_id
                ),
                data: json!({
                    "sessionAction": "sendPrompt",
                    "sessionId": outcome.session_id,
                    "title": outcome.title,
                    "started": outcome.started,
                    "cardId": card_id,
                    "action": action,
                }),
                extra_payloads: vec![AgentSessionEventPayload::AppActionCard {
                    card_id,
                    call_id: ctx.call_id.into(),
                    kind: AppActionCardKind::AgentSession,
                    title: outcome.title,
                    subtitle: Some(outcome.session_id),
                    action,
                }],
            })
        }
        "status" => {
            let target_ids = resolve_target_session_ids(
                ctx.session_id,
                args.target_session_id,
                args.target_session_ids,
                "status",
            )?;
            let mut items = Vec::with_capacity(target_ids.len());
            for id in &target_ids {
                items.push(inspect_orchestrated_session_status(
                    ctx.sessions,
                    ctx.session_id,
                    id,
                )?);
            }
            let summary = format_status_summary(&items);
            Ok(AppControlExecution {
                summary,
                data: json!({
                    "sessionAction": "status",
                    "sessions": items,
                }),
                extra_payloads: Vec::new(),
            })
        }
        "readResult" => {
            let target_session_id = args
                .target_session_id
                .ok_or("app_session action 'readResult' requires 'targetSessionId'")?;
            super::session::validate_identifier(&target_session_id, "targetSessionId")?;
            if target_session_id == ctx.session_id {
                return Err(
                    "APP_ACTION_INVALID_TARGET: cannot readResult of the current active session"
                        .into(),
                );
            }
            let max_bytes = args
                .max_result_bytes
                .unwrap_or(DEFAULT_READ_RESULT_BYTES)
                .clamp(MIN_READ_RESULT_BYTES, MAX_READ_RESULT_BYTES);
            let outcome = read_orchestrated_session_result(
                ctx.sessions,
                ctx.session_id,
                &target_session_id,
                max_bytes,
            )?;
            let summary = format!(
                "Read outcome from AI session '{}' (status: {})",
                outcome.title, outcome.status
            );
            Ok(AppControlExecution {
                summary,
                data: json!({
                    "sessionAction": "readResult",
                    "result": outcome,
                }),
                extra_payloads: Vec::new(),
            })
        }
        "wait" | "stop" => Err(format!(
            "APP_ACTION_ASYNC_REQUIRED: app_session action '{}' must be dispatched asynchronously",
            args.action
        )),
        other => Err(format!("Unsupported app_session action: {other}")),
    }
}

fn ensure_not_recursive_orchestrator(
    sessions: &AgentSessionStore,
    origin_session_id: &str,
    action: &str,
) -> Result<(), String> {
    if sessions.orchestrated_by(origin_session_id).is_some() {
        return Err(format!(
            "APP_ACTION_RECURSION_FORBIDDEN: a session started by another orchestrator cannot invoke app_session '{action}' on other root sessions"
        ));
    }
    Ok(())
}

fn session_status_str(status: super::AgentSessionStatus) -> &'static str {
    match status {
        super::AgentSessionStatus::Idle => "idle",
        super::AgentSessionStatus::Running => "running",
        super::AgentSessionStatus::Waiting => "waiting",
        super::AgentSessionStatus::Cancelled => "cancelled",
        super::AgentSessionStatus::Completed => "completed",
        super::AgentSessionStatus::Failed => "failed",
    }
}

fn waiting_reason_from_recovery(
    recovery: &super::AgentRecoveryCheckpoint,
) -> (Option<&'static str>, Option<String>) {
    match recovery.kind {
        super::AgentRecoveryCheckpointKind::WaitingApproval => {
            let tool = recovery.tool_name.as_deref().unwrap_or("tool");
            let summary = crate::redaction::redact_sensitive_text(&recovery.summary);
            (
                Some("pendingApproval"),
                Some(truncate_utf8(&format!("{tool}: {summary}"), 256).0),
            )
        }
        super::AgentRecoveryCheckpointKind::WaitingQuestion => {
            let summary = crate::redaction::redact_sensitive_text(&recovery.summary);
            (
                Some("pendingQuestion"),
                Some(truncate_utf8(&summary, 256).0),
            )
        }
        super::AgentRecoveryCheckpointKind::WaitingSkillProposal => {
            (Some("pendingSkillProposal"), None)
        }
        _ => (None, None),
    }
}

fn truncate_utf8(input: &str, max_bytes: usize) -> (String, bool) {
    if input.len() <= max_bytes {
        return (input.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    (input[..end].to_string(), true)
}

fn resolve_target_session_ids(
    origin_session_id: &str,
    single: Option<String>,
    multiple: Option<Vec<String>>,
    action: &str,
) -> Result<Vec<String>, String> {
    let mut ids = Vec::new();
    if let Some(id) = single {
        ids.push(id);
    }
    if let Some(many) = multiple {
        ids.extend(many);
    }
    if ids.is_empty() {
        return Err(format!(
            "app_session action '{action}' requires 'targetSessionId' or 'targetSessionIds'"
        ));
    }
    let mut unique = Vec::new();
    for id in ids {
        super::session::validate_identifier(&id, "targetSessionId")?;
        if id == origin_session_id {
            return Err(format!(
                "APP_ACTION_INVALID_TARGET: cannot '{action}' the current active session"
            ));
        }
        if !unique.contains(&id) {
            unique.push(id);
        }
    }
    if unique.len() > MAX_WATCHED_SESSIONS {
        return Err(format!(
            "app_session action '{action}' supports at most {MAX_WATCHED_SESSIONS} target sessions"
        ));
    }
    Ok(unique)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrchestratedPlanProgress {
    pub(crate) total: usize,
    pub(crate) completed: usize,
    pub(crate) in_progress: usize,
    pub(crate) blocked: usize,
    pub(crate) failed: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrchestratedSessionStatus {
    pub(crate) session_id: String,
    pub(crate) title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) target_label: Option<String>,
    pub(crate) status: String,
    pub(crate) ended: bool,
    pub(crate) archived: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) waiting_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) waiting_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) plan_progress: Option<OrchestratedPlanProgress>,
    pub(crate) pending_turns: usize,
    pub(crate) event_count: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrchestratedSessionResult {
    pub(crate) session_id: String,
    pub(crate) title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) target_label: Option<String>,
    pub(crate) status: String,
    pub(crate) ended: bool,
    pub(crate) archived: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) waiting_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) waiting_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) final_assistant_text: Option<String>,
    pub(crate) text_truncated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) modified_files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) plan_progress: Option<OrchestratedPlanProgress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error_summary: Option<String>,
}

fn summarize_plan_progress(
    plan: Option<&super::projection::AgentTaskPlanProjection>,
) -> Option<OrchestratedPlanProgress> {
    let steps = &plan?.steps;
    if steps.is_empty() {
        return None;
    }
    let mut completed = 0;
    let mut in_progress = 0;
    let mut blocked = 0;
    let mut failed = 0;
    for step in steps {
        match step.status {
            super::AgentPlanStepStatus::Completed => completed += 1,
            super::AgentPlanStepStatus::InProgress => in_progress += 1,
            super::AgentPlanStepStatus::Blocked => blocked += 1,
            super::AgentPlanStepStatus::Failed => failed += 1,
            super::AgentPlanStepStatus::Pending => {}
        }
    }
    Some(OrchestratedPlanProgress {
        total: steps.len(),
        completed,
        in_progress,
        blocked,
        failed,
    })
}

fn status_from_snapshot(
    target_session_id: &str,
    snapshot: &super::AgentSessionSnapshot,
) -> Result<OrchestratedSessionStatus, String> {
    if snapshot.header.parent_session_id.is_some() || snapshot.header.subagent.is_some() {
        return Err(
            "APP_ACTION_INVALID_TARGET: app_session targets only independent root sessions; use inspect_child_agent for subagents"
                .into(),
        );
    }
    let title = snapshot
        .header
        .title
        .clone()
        .unwrap_or_else(|| snapshot.header.goal.clone());
    let target_label = snapshot
        .header
        .target
        .as_ref()
        .and_then(|target| target.label.clone().or_else(|| target.host.clone()));
    let (waiting_reason, waiting_detail) = waiting_reason_from_recovery(&snapshot.recovery);
    Ok(OrchestratedSessionStatus {
        session_id: target_session_id.to_string(),
        title,
        target_label,
        status: session_status_str(snapshot.status).to_string(),
        ended: snapshot.ended,
        archived: snapshot.archived,
        waiting_reason: waiting_reason.map(str::to_owned),
        waiting_detail,
        plan_progress: summarize_plan_progress(snapshot.task.plan.as_ref()),
        pending_turns: snapshot.inbox.next_turn.len(),
        event_count: snapshot.event_count,
    })
}

fn inspect_orchestrated_session_status(
    sessions: &AgentSessionStore,
    origin_session_id: &str,
    target_session_id: &str,
) -> Result<OrchestratedSessionStatus, String> {
    if target_session_id == origin_session_id {
        return Err("APP_ACTION_INVALID_TARGET: cannot inspect current active session".into());
    }
    let snapshot = sessions.snapshot(target_session_id)?;
    status_from_snapshot(target_session_id, &snapshot)
}

fn read_orchestrated_session_result(
    sessions: &AgentSessionStore,
    origin_session_id: &str,
    target_session_id: &str,
    max_bytes: usize,
) -> Result<OrchestratedSessionResult, String> {
    if target_session_id == origin_session_id {
        return Err("APP_ACTION_INVALID_TARGET: cannot inspect current active session".into());
    }
    let snapshot = sessions.snapshot(target_session_id)?;
    let status = status_from_snapshot(target_session_id, &snapshot)?;

    let raw_assistant = snapshot
        .surface
        .messages
        .iter()
        .rev()
        .find_map(|msg| match msg {
            super::AgentSurfaceMessage::Assistant { content, .. } => {
                let text = content
                    .iter()
                    .filter_map(|block| match block {
                        super::AgentAssistantContentBlock::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let trimmed = text.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_string())
            }
            _ => None,
        });
    let (final_assistant_text, text_truncated) = match raw_assistant {
        Some(text) => {
            let redacted = crate::redaction::redact_sensitive_text(&text);
            let (bounded, truncated) = truncate_utf8(&redacted, max_bytes);
            (Some(bounded), truncated)
        }
        None => (None, false),
    };

    let modified_files = sessions
        .read_events(target_session_id, |events| {
            let mask = super::active_event_mask(events);
            let mut paths = Vec::new();
            let mut completed_calls = std::collections::HashSet::new();
            for (index, event) in events.iter().enumerate() {
                if !mask[index] {
                    continue;
                }
                if let AgentSessionEventPayload::ToolResult {
                    call_id,
                    status: super::AgentToolResultStatus::Completed,
                    ..
                } = &event.payload
                {
                    completed_calls.insert(call_id.as_str());
                }
            }
            for (index, event) in events.iter().enumerate() {
                if !mask[index] {
                    continue;
                }
                if let AgentSessionEventPayload::ToolCall { call } = &event.payload {
                    if !completed_calls.contains(call.call_id.as_str()) {
                        continue;
                    }
                    if !matches!(
                        call.name.as_str(),
                        "write_file" | "edit_file" | "apply_patch" | "trash_file"
                    ) {
                        continue;
                    }
                    if call.name == "apply_patch"
                        && call.arguments.get("dryRun").and_then(Value::as_bool) == Some(true)
                    {
                        continue;
                    }
                    let mut extracted: Vec<&str> = Vec::new();
                    if let Some(path) = call.arguments.get("path").and_then(Value::as_str) {
                        extracted.push(path);
                    }
                    if call.name == "apply_patch" {
                        if let Some(items) = call
                            .arguments
                            .get("preconditions")
                            .and_then(Value::as_array)
                        {
                            for item in items {
                                if let Some(path) = item.get("path").and_then(Value::as_str) {
                                    extracted.push(path);
                                }
                            }
                        }
                    }
                    for path in extracted {
                        let redacted = crate::redaction::redact_sensitive_text(path);
                        if !paths.contains(&redacted) {
                            paths.push(redacted);
                            if paths.len() >= MAX_MODIFIED_FILES_SUMMARY {
                                break;
                            }
                        }
                    }
                    if paths.len() >= MAX_MODIFIED_FILES_SUMMARY {
                        break;
                    }
                }
            }
            paths
        })
        .unwrap_or_default();

    let error_summary = if matches!(
        snapshot.status,
        super::AgentSessionStatus::Failed | super::AgentSessionStatus::Cancelled
    ) {
        let summary = crate::redaction::redact_sensitive_text(&snapshot.recovery.summary);
        (!summary.trim().is_empty()).then(|| truncate_utf8(&summary, 512).0)
    } else {
        None
    };

    Ok(OrchestratedSessionResult {
        session_id: status.session_id,
        title: status.title,
        target_label: status.target_label,
        status: status.status,
        ended: status.ended,
        archived: status.archived,
        waiting_reason: status.waiting_reason,
        waiting_detail: status.waiting_detail,
        final_assistant_text,
        text_truncated,
        modified_files,
        plan_progress: status.plan_progress,
        error_summary,
    })
}

fn format_status_summary(items: &[OrchestratedSessionStatus]) -> String {
    if items.len() == 1 {
        let item = &items[0];
        return match item.waiting_reason.as_deref() {
            Some(reason) => format!(
                "AI session '{}' is {} ({})",
                item.title, item.status, reason
            ),
            None => format!("AI session '{}' is {}", item.title, item.status),
        };
    }
    let parts: Vec<String> = items
        .iter()
        .map(|item| format!("{}={}", item.title, item.status))
        .collect();
    format!("Checked {} AI sessions: {}", items.len(), parts.join(", "))
}

fn is_settled_or_gated(item: &OrchestratedSessionStatus) -> bool {
    item.ended
        || item.archived
        || item.waiting_reason.is_some()
        || !(item.status == "running" || (item.status == "idle" && item.pending_turns > 0))
}

pub(crate) fn is_async_app_session_call(tool_name: &str, arguments: &Value) -> bool {
    tool_name == APP_SESSION_TOOL
        && matches!(
            arguments.get("action").and_then(Value::as_str),
            Some("wait" | "stop")
        )
}

pub(crate) async fn execute_async_app_session_tool(
    sessions: &AgentSessionStore,
    origin_session_id: &str,
    is_subagent: bool,
    permission_mode: AgentSessionPermissionMode,
    call_id: &str,
    coordinator: Option<&dyn AppSessionCoordinator>,
    arguments: Value,
    cancellation: tokio_util::sync::CancellationToken,
) -> Result<AppControlExecution, String> {
    ensure_root_session(is_subagent, APP_SESSION_TOOL)?;
    let args: AppSessionArguments = serde_json::from_value(arguments)
        .map_err(|e| format!("Invalid app_session arguments: {e}"))?;
    let explanation = args.explanation.trim().to_string();
    if explanation.is_empty() || explanation.len() > MAX_SUMMARY_BYTES {
        return Err("app_session explanation must be 1..=512 bytes".into());
    }
    ensure_secret_free("explanation", &explanation)?;

    match args.action.as_str() {
        "wait" => {
            let target_ids = resolve_target_session_ids(
                origin_session_id,
                args.target_session_id,
                args.target_session_ids,
                "wait",
            )?;
            let wait_all = match args.wait_mode.as_deref().unwrap_or("any") {
                "any" => false,
                "all" => true,
                other => return Err(format!("Unsupported waitMode: {other}")),
            };
            let timeout_ms = args
                .timeout_ms
                .unwrap_or(DEFAULT_WAIT_TIMEOUT_MS)
                .clamp(MIN_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS);
            let mut rx = sessions.subscribe_session_changes();
            let deadline =
                tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
            let mut timed_out = false;
            let mut cancelled = false;
            let statuses = loop {
                let mut current = Vec::with_capacity(target_ids.len());
                for id in &target_ids {
                    current.push(inspect_orchestrated_session_status(
                        sessions,
                        origin_session_id,
                        id,
                    )?);
                }
                let has_gated = current.iter().any(|item| item.waiting_reason.is_some());
                let done = has_gated
                    || if wait_all {
                        current.iter().all(is_settled_or_gated)
                    } else {
                        current.iter().any(is_settled_or_gated)
                    };
                if done {
                    break current;
                }
                if cancellation.is_cancelled() {
                    cancelled = true;
                    break current;
                }
                let should_break = loop {
                    tokio::select! {
                        _ = cancellation.cancelled() => {
                            cancelled = true;
                            break true;
                        }
                        _ = tokio::time::sleep_until(deadline) => {
                            timed_out = true;
                            break true;
                        }
                        changed = rx.recv() => {
                            match changed {
                                Ok(changed_id) if target_ids.contains(&changed_id) => break false,
                                Ok(_) => continue,
                                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break false,
                                Err(tokio::sync::broadcast::error::RecvError::Closed) => break true,
                            }
                        }
                    }
                };
                if should_break {
                    break current;
                }
            };
            let waiting_sessions: Vec<&OrchestratedSessionStatus> = statuses
                .iter()
                .filter(|item| item.waiting_reason.is_some())
                .collect();
            let summary = if cancelled {
                "Cancelled waiting for target AI sessions".to_string()
            } else if timed_out {
                format!("Timed out waiting: {}", format_status_summary(&statuses))
            } else if !waiting_sessions.is_empty() {
                format!(
                    "Target AI session requires human input: {}",
                    format_status_summary(&statuses)
                )
            } else {
                format_status_summary(&statuses)
            };
            Ok(AppControlExecution {
                summary,
                data: json!({
                    "sessionAction": "wait",
                    "waitMode": if wait_all { "all" } else { "any" },
                    "timedOut": timed_out,
                    "cancelled": cancelled,
                    "hasWaitingApprovalOrQuestion": !waiting_sessions.is_empty(),
                    "sessions": statuses,
                }),
                extra_payloads: Vec::new(),
            })
        }
        "stop" => {
            ensure_not_recursive_orchestrator(sessions, origin_session_id, "stop")?;
            if matches!(
                permission_mode,
                AgentSessionPermissionMode::Plan | AgentSessionPermissionMode::RequestApproval
            ) {
                return Err(
                    "APP_ACTION_APPROVAL_REQUIRED: cross-session stop is disabled in plan and requestApproval modes; open the target session for the user instead"
                        .into(),
                );
            }
            let target_session_id = args
                .target_session_id
                .ok_or("app_session action 'stop' requires 'targetSessionId'")?;
            super::session::validate_identifier(&target_session_id, "targetSessionId")?;
            if target_session_id == origin_session_id {
                return Err(
                    "APP_ACTION_INVALID_TARGET: cannot stop the current active session".into(),
                );
            }
            let coordinator = coordinator
                .ok_or("APP_SESSION_UNAVAILABLE: session coordinator is not configured")?;
            let outcome = coordinator.stop_root_session(&target_session_id).await?;
            let action = AppUiAction::OpenAgentSession {
                agent_session_id: outcome.session_id.clone(),
            };
            let card_id = format!("app-card-{}", Uuid::new_v4());
            Ok(AppControlExecution {
                summary: format!(
                    "Stopped AI session '{}' ({})",
                    outcome.title, outcome.session_id
                ),
                data: json!({
                    "sessionAction": "stop",
                    "sessionId": outcome.session_id,
                    "title": outcome.title,
                    "status": outcome.status,
                    "cardId": card_id,
                    "action": action,
                }),
                extra_payloads: vec![AgentSessionEventPayload::AppActionCard {
                    card_id,
                    call_id: call_id.into(),
                    kind: AppActionCardKind::AgentSession,
                    title: outcome.title,
                    subtitle: Some(outcome.session_id),
                    action,
                }],
            })
        }
        other => Err(format!("Unsupported async app_session action: {other}")),
    }
}

fn truncate_utf8_bytes(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

pub(crate) fn validate_payload(event: &AgentSessionEvent) -> Result<(), String> {
    match &event.payload {
        AgentSessionEventPayload::AppActionDispatched {
            action_id, call_id, ..
        } => {
            super::session::validate_identifier(action_id, "actionId")?;
            super::session::validate_identifier(call_id, "callId")?;
            Ok(())
        }
        AgentSessionEventPayload::AppActionCard {
            card_id,
            call_id,
            title,
            ..
        } => {
            super::session::validate_identifier(card_id, "cardId")?;
            super::session::validate_identifier(call_id, "callId")?;
            if title.trim().is_empty() || title.len() > 256 {
                return Err("AppActionCard title must be 1..=256 bytes".into());
            }
            Ok(())
        }
        AgentSessionEventPayload::AppActionProposalRequested {
            proposal_id,
            call_id,
            summary,
            draft,
            ..
        } => {
            super::session::validate_identifier(proposal_id, "proposalId")?;
            super::session::validate_identifier(call_id, "callId")?;
            if summary.trim().is_empty() || summary.len() > MAX_SUMMARY_BYTES {
                return Err("AppActionProposalRequested summary must be 1..=512 bytes".into());
            }
            if !draft.is_object() {
                return Err("AppActionProposalRequested draft must be a JSON object".into());
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ProfileAuthMethod, ProfileRow};

    struct MockInspector {
        profiles: Vec<RedactedProfileSummary>,
        terminals: Vec<RedactedTerminalSummary>,
        forwards: Vec<RedactedPortForwardSummary>,
    }

    impl AppWorkspaceInspector for MockInspector {
        fn list_profiles(&self) -> Result<Vec<RedactedProfileSummary>, String> {
            Ok(self.profiles.clone())
        }
        fn list_terminals(&self) -> Result<Vec<RedactedTerminalSummary>, String> {
            Ok(self.terminals.clone())
        }
        fn list_port_forwards(&self) -> Result<Vec<RedactedPortForwardSummary>, String> {
            Ok(self.forwards.clone())
        }
    }

    #[test]
    fn redact_profile_row_omits_keychain_and_jump_secrets() {
        let row = ProfileRow {
            id: "prod-1".into(),
            name: "Production API".into(),
            host: "10.0.0.10".into(),
            port: 22,
            username: "deploy".into(),
            auth_method: ProfileAuthMethod::Key,
            keychain_key_id: Some("secret-keychain-id".into()),
            jump_host_config: Some(r#"{"host":"bastion","password":"super-secret"}"#.into()),
            organization_json: Some(
                r#"{"group":"prod","tags":["api","blue"],"favorite":true,"portForwards":[{"id":"pf-1"}]}"#
                    .into(),
            ),
            created_at: 1,
            updated_at: 2,
        };
        let summary = redact_profile_row(row);
        let serialized = serde_json::to_string(&summary).unwrap();
        assert!(!serialized.contains("secret-keychain-id"));
        assert!(!serialized.contains("super-secret"));
        assert!(summary.has_jump_host);
        assert_eq!(summary.group.as_deref(), Some("prod"));
        assert_eq!(summary.tags, vec!["api", "blue"]);
        assert_eq!(summary.port_forward_count, 1);
    }

    struct MockCoordinator;

    impl AppSessionCoordinator for MockCoordinator {
        fn create_root_session(
            &self,
            _origin_session_id: &str,
            request: AppCreateSessionRequest,
        ) -> Result<AppCreatedSessionOutcome, String> {
            Ok(AppCreatedSessionOutcome {
                session_id: "session-created-1".into(),
                title: request.title.unwrap_or_else(|| "Investigate DB".into()),
                started: request.auto_start && request.prompt.is_some(),
                prompt_queued: request.prompt.is_some(),
                target_label: request.profile_id,
            })
        }

        fn send_prompt_to_root_session(
            &self,
            _origin_session_id: &str,
            target_session_id: &str,
            _prompt: String,
        ) -> Result<AppSentPromptOutcome, String> {
            Ok(AppSentPromptOutcome {
                session_id: target_session_id.into(),
                title: "Existing session".into(),
                started: true,
            })
        }

        fn stop_root_session(&self, target_session_id: &str) -> AppStopSessionFuture<'_> {
            let id = target_session_id.to_string();
            Box::pin(async move {
                Ok(AppStoppedSessionOutcome {
                    session_id: id,
                    title: "Existing session".into(),
                    status: "idle".into(),
                })
            })
        }
    }

    fn call_ctx<'a>(
        store: &'a AgentSessionStore,
        is_subagent: bool,
        call_id: &'a str,
        sessions_created_in_turn: usize,
        inspector: Option<&'a dyn AppWorkspaceInspector>,
        coordinator: Option<&'a dyn AppSessionCoordinator>,
    ) -> AppControlCallContext<'a> {
        AppControlCallContext {
            session_id: "session-origin",
            is_subagent,
            permission_mode: AgentSessionPermissionMode::ScopedAutopilot,
            call_id,
            sessions_created_in_turn,
            sessions: store,
            inspector,
            coordinator,
        }
    }

    #[test]
    fn subagent_cannot_call_root_only_app_tools() {
        let store = AgentSessionStore::default();
        let nav_err = execute_app_control_tool(
            call_ctx(&store, true, "call-1", 0, None, None),
            APP_NAVIGATE_TOOL,
            json!({ "target": "workbenchTab", "workbenchTab": "logs" }),
        )
        .err()
        .expect("subagent navigation must fail");
        assert!(nav_err.contains("APP_ACTION_ROOT_ONLY"));

        let prop_err = execute_app_control_tool(
            call_ctx(&store, true, "call-2", 0, None, None),
            APP_PROPOSE_ACTION_TOOL,
            json!({
                "kind": "connectionProfile",
                "summary": "Add host",
                "draft": { "host": "10.0.0.5" }
            }),
        )
        .err()
        .expect("subagent proposal must fail");
        assert!(prop_err.contains("APP_ACTION_ROOT_ONLY"));

        let term_err = execute_app_control_tool(
            call_ctx(&store, true, "call-3", 0, None, None),
            APP_TERMINAL_TOOL,
            json!({ "action": "openLocal", "explanation": "Open local shell" }),
        )
        .err()
        .expect("subagent terminal open must fail");
        assert!(term_err.contains("APP_ACTION_ROOT_ONLY"));

        let sess_err = execute_app_control_tool(
            call_ctx(&store, true, "call-4", 0, None, Some(&MockCoordinator)),
            APP_SESSION_TOOL,
            json!({ "action": "create", "explanation": "Spawn separate session" }),
        )
        .err()
        .expect("subagent session create must fail");
        assert!(sess_err.contains("APP_ACTION_ROOT_ONLY"));
    }

    #[test]
    fn propose_action_rejects_embedded_secrets_and_unknown_credential_fields() {
        let store = AgentSessionStore::default();

        let unknown_field = execute_app_control_tool(
            call_ctx(&store, false, "call-1", 0, None, None),
            APP_PROPOSE_ACTION_TOOL,
            json!({
                "kind": "connectionProfile",
                "summary": "Add prod host",
                "draft": { "host": "10.0.0.5", "password": "raw-password" }
            }),
        )
        .err()
        .expect("password field must be rejected");
        assert!(unknown_field.contains("unknown field"));

        let leaked_token = execute_app_control_tool(
            call_ctx(&store, false, "call-2", 0, None, None),
            APP_PROPOSE_ACTION_TOOL,
            json!({
                "kind": "connectionProfile",
                "summary": "Add prod host",
                "draft": {
                    "host": "10.0.0.5",
                    "notes": "Authorization: Bearer sk-1234567890abcdef1234567890"
                }
            }),
        )
        .err()
        .expect("embedded bearer token must be rejected");
        assert!(leaked_token.contains("APP_ACTION_REDACTION_REQUIRED"));
    }

    #[test]
    fn navigate_and_propose_produce_valid_event_v5_payloads() {
        let store = AgentSessionStore::default();
        let inspector = MockInspector {
            profiles: vec![RedactedProfileSummary {
                id: "p1".into(),
                name: "Prod Web".into(),
                host: "10.0.1.5".into(),
                port: 22,
                username: "ops".into(),
                auth_method: "key".into(),
                has_jump_host: false,
                group: Some("prod".into()),
                tags: vec!["web".into()],
                favorite: true,
                port_forward_count: 1,
            }],
            terminals: vec![],
            forwards: vec![],
        };

        let nav = execute_app_control_tool(
            call_ctx(&store, false, "call-nav", 0, Some(&inspector), None),
            APP_NAVIGATE_TOOL,
            json!({ "target": "sftpPath", "profileId": "p1", "path": "/var/log/nginx" }),
        )
        .expect("navigation succeeds");
        assert_eq!(nav.extra_payloads.len(), 2);

        let prop = execute_app_control_tool(
            call_ctx(&store, false, "call-prop", 0, Some(&inspector), None),
            APP_PROPOSE_ACTION_TOOL,
            json!({
                "kind": "portForward",
                "summary": "Forward local 8080 to nginx",
                "draft": {
                    "profileId": "p1",
                    "name": "Nginx Local",
                    "kind": "local",
                    "localPort": 8080,
                    "remoteHost": "127.0.0.1",
                    "remotePort": 80,
                    "autoStart": false
                }
            }),
        )
        .expect("proposal succeeds");
        assert_eq!(prop.extra_payloads.len(), 3);
        for payload in nav.extra_payloads.into_iter().chain(prop.extra_payloads) {
            let event = AgentSessionEvent::new("s1".into(), 1, 1000, None, None, payload);
            validate_payload(&event).expect("event payload validates");
        }
    }

    #[test]
    fn app_terminal_validates_profile_and_dispatches_standard_connect_flow() {
        let store = AgentSessionStore::default();
        let inspector = MockInspector {
            profiles: vec![RedactedProfileSummary {
                id: "p1".into(),
                name: "Prod API".into(),
                host: "10.0.1.5".into(),
                port: 22,
                username: "ops".into(),
                auth_method: "key".into(),
                has_jump_host: false,
                group: None,
                tags: vec![],
                favorite: false,
                port_forward_count: 0,
            }],
            terminals: vec![],
            forwards: vec![],
        };

        let missing = execute_app_control_tool(
            call_ctx(&store, false, "call-t0", 0, Some(&inspector), None),
            APP_TERMINAL_TOOL,
            json!({
                "action": "openProfile",
                "profileId": "does-not-exist",
                "explanation": "Connect missing host"
            }),
        )
        .err()
        .expect("unknown profile must fail");
        assert!(missing.contains("Unknown profileId"));

        let opened = execute_app_control_tool(
            call_ctx(&store, false, "call-t1", 0, Some(&inspector), None),
            APP_TERMINAL_TOOL,
            json!({
                "action": "openProfile",
                "profileId": "p1",
                "initialDirectory": "/var/log/nginx",
                "explanation": "Open prod terminal"
            }),
        )
        .expect("openProfile succeeds");
        assert_eq!(opened.extra_payloads.len(), 2);
        assert!(matches!(
            &opened.extra_payloads[1],
            AgentSessionEventPayload::AppActionDispatched {
                action: AppUiAction::ConnectTerminalProfile { profile_id, initial_directory },
                ..
            } if profile_id == "p1" && initial_directory.as_deref() == Some("/var/log/nginx")
        ));
    }

    #[test]
    fn app_session_respects_stay_in_view_default_rate_limit_and_self_target_guard() {
        let store = AgentSessionStore::default();
        let coordinator = MockCoordinator;

        // Default focusNewSession=false emits only a durable card without stealing focus.
        let created_card_only = execute_app_control_tool(
            call_ctx(&store, false, "call-s1", 0, None, Some(&coordinator)),
            APP_SESSION_TOOL,
            json!({
                "action": "create",
                "title": "DB slow query triage",
                "prompt": "Check slow query log",
                "explanation": "Start parallel root session"
            }),
        )
        .expect("create succeeds");
        assert_eq!(created_card_only.extra_payloads.len(), 1);
        assert!(matches!(
            &created_card_only.extra_payloads[0],
            AgentSessionEventPayload::AppActionCard {
                kind: AppActionCardKind::AgentSession,
                ..
            }
        ));

        // Explicit focusNewSession=true also dispatches OpenAgentSession.
        let created_focused = execute_app_control_tool(
            call_ctx(&store, false, "call-s2", 1, None, Some(&coordinator)),
            APP_SESSION_TOOL,
            json!({
                "action": "create",
                "title": "Switch immediately",
                "focusNewSession": true,
                "explanation": "Create and switch"
            }),
        )
        .expect("create focused succeeds");
        assert_eq!(created_focused.extra_payloads.len(), 2);

        // Rate limit at MAX_APP_SESSIONS_PER_TURN.
        let limited = execute_app_control_tool(
            call_ctx(
                &store,
                false,
                "call-s3",
                MAX_APP_SESSIONS_PER_TURN,
                None,
                Some(&coordinator),
            ),
            APP_SESSION_TOOL,
            json!({
                "action": "create",
                "explanation": "Exceed turn limit"
            }),
        )
        .err()
        .expect("rate limit must trigger");
        assert!(limited.contains("APP_ACTION_RATE_LIMITED"));

        // Self-target sendPrompt is forbidden.
        let self_send = execute_app_control_tool(
            call_ctx(&store, false, "call-s4", 0, None, Some(&coordinator)),
            APP_SESSION_TOOL,
            json!({
                "action": "sendPrompt",
                "targetSessionId": "session-origin",
                "prompt": "Loop forever",
                "explanation": "Self send"
            }),
        )
        .err()
        .expect("self sendPrompt must fail");
        assert!(self_send.contains("APP_ACTION_INVALID_TARGET"));
    }

    #[test]
    fn request_approval_mode_blocks_silent_autostart_and_cross_session_send_prompt() {
        let store = AgentSessionStore::default();
        let coordinator = MockCoordinator;
        let approval_ctx = |call_id| AppControlCallContext {
            session_id: "session-origin",
            is_subagent: false,
            permission_mode: AgentSessionPermissionMode::RequestApproval,
            call_id,
            sessions_created_in_turn: 0,
            sessions: &store,
            inspector: None,
            coordinator: Some(&coordinator),
        };

        let created = execute_app_control_tool(
            approval_ctx("call-req-1"),
            APP_SESSION_TOOL,
            json!({
                "action": "create",
                "title": "Audit host",
                "prompt": "Check syslog",
                "autoStart": true,
                "explanation": "Create session under requestApproval"
            }),
        )
        .expect("create succeeds in gated manual-start mode");
        assert_eq!(created.data["started"], json!(false));
        assert_eq!(created.data["requiresManualStart"], json!(true));
        assert_eq!(created.data["promptQueued"], json!(true));

        let send_err = execute_app_control_tool(
            approval_ctx("call-req-2"),
            APP_SESSION_TOOL,
            json!({
                "action": "sendPrompt",
                "targetSessionId": "session-other",
                "prompt": "Run diagnostics",
                "explanation": "Send prompt across sessions"
            }),
        )
        .err()
        .expect("sendPrompt must be blocked in requestApproval mode");
        assert!(send_err.contains("APP_ACTION_APPROVAL_REQUIRED"));
    }

    #[test]
    fn propose_action_schema_disallows_open_additional_properties() {
        let schema = propose_action_schema();
        assert_eq!(schema["additionalProperties"], json!(false));
        let draft = &schema["properties"]["draft"];
        assert_eq!(draft["additionalProperties"], json!(false));
        assert!(draft["properties"].is_object());
        let branches = draft["oneOf"].as_array().expect("draft oneOf branches");
        assert_eq!(branches.len(), 3);
        for branch in branches {
            assert_eq!(branch["additionalProperties"], json!(false));
            assert!(branch["properties"].is_object());
        }
        assert_eq!(
            branches[2]["anyOf"],
            json!([{ "required": ["preset"] }, { "required": ["routeId"] }])
        );
        assert_eq!(
            branches[2]["properties"]["models"]["items"]["additionalProperties"],
            json!(false)
        );
        let tools = crate::agent_runtime::model_tools::default_model_tools();
        let inspect_tool = tools
            .iter()
            .find(|tool| tool.name == APP_INSPECT_TOOL)
            .expect("app_inspect tool");
        assert!(inspect_tool.description.contains("aiProviders"));
        let propose_tool = tools
            .iter()
            .find(|tool| tool.name == APP_PROPOSE_ACTION_TOOL)
            .expect("app_propose_action tool");
        assert!(propose_tool.description.contains("aiProviderRoute"));
        let configure_tool = tools
            .iter()
            .find(|tool| tool.name == APP_CONFIGURE_AI_TOOL)
            .expect("app_configure_ai tool");
        assert_eq!(
            configure_tool.input_schema["additionalProperties"],
            json!(false)
        );
        assert_eq!(
            configure_tool.input_schema["properties"]["models"]["items"]["additionalProperties"],
            json!(false)
        );
        assert_eq!(
            branches[0]["properties"]["notes"]["maxLength"],
            json!(MAX_NOTES_BYTES)
        );
    }

    #[test]
    fn app_configure_ai_supports_direct_catalog_route_default_and_session_switching_with_guards() {
        struct DirectAiConfigInspector {
            dir: tempfile::TempDir,
            db: crate::db::Database,
            routes: crate::llm::routes::RouteStore,
            switched: Mutex<Vec<(String, crate::llm::routes::ModelSelection)>>,
        }
        impl DirectAiConfigInspector {
            fn new() -> Self {
                let dir = tempfile::tempdir().unwrap();
                let layout = crate::storage_layout::StorageLayout::new(dir.path());
                let db = crate::db::Database::open(&dir.path().join("db.sqlite")).unwrap();
                crate::llm::catalog::hydrate_runtime_overrides(Some(&layout), &db);
                let credentials = crate::keychain::CredentialManager::in_memory_for_tests();
                let routes =
                    crate::llm::routes::RouteStore::open(db.clone(), credentials.clone()).unwrap();
                routes
                    .save(
                        vec![crate::llm::routes::ProviderRoute {
                            id: "minimax".into(),
                            revision: 1,
                            display_name: "MiniMax".into(),
                            adapter_id: "chat-completions".into(),
                            base_url: "https://api.minimax.chat/v1".into(),
                            auth: crate::llm::routes::RouteAuth::None,
                            replay_domain_id: "domain-minimax".into(),
                            preset_id: "minimax".into(),
                            models: None,
                            model_overrides: None,
                            defaults: Some(crate::llm::routes::ModelSelection {
                                route_id: "minimax".into(),
                                model_id: "MiniMax-M4".into(),
                                reasoning_effort: None,
                            }),
                            fallback_selection: None,
                            retry_policy: Default::default(),
                            timeouts: Default::default(),
                        }],
                        Some(crate::llm::routes::ModelSelection {
                            route_id: "minimax".into(),
                            model_id: "MiniMax-M4".into(),
                            reasoning_effort: None,
                        }),
                        1,
                        std::collections::BTreeMap::new(),
                    )
                    .unwrap();
                Self {
                    dir,
                    db,
                    routes,
                    switched: Mutex::new(Vec::new()),
                }
            }
        }
        impl Drop for DirectAiConfigInspector {
            fn drop(&mut self) {
                let _ = self.routes.reset_catalog_overrides();
                crate::llm::catalog::hydrate_runtime_overrides(None, &self.db);
            }
        }
        impl AppWorkspaceInspector for DirectAiConfigInspector {
            fn list_profiles(&self) -> Result<Vec<RedactedProfileSummary>, String> {
                Ok(Vec::new())
            }
            fn list_terminals(&self) -> Result<Vec<RedactedTerminalSummary>, String> {
                Ok(Vec::new())
            }
            fn list_port_forwards(&self) -> Result<Vec<RedactedPortForwardSummary>, String> {
                Ok(Vec::new())
            }
            fn apply_catalog_override(
                &self,
                _session_id: &str,
                input: crate::llm::catalog::CatalogOverrideApplyInput,
            ) -> Result<crate::llm::catalog::CatalogDefaultsSnapshot, String> {
                crate::llm::catalog::apply_runtime_override_input(&self.db, input)
            }
            fn reset_catalog_overrides(
                &self,
                _session_id: &str,
            ) -> Result<crate::llm::catalog::CatalogDefaultsSnapshot, String> {
                self.routes.reset_catalog_overrides()
            }
            fn update_route_model(
                &self,
                _session_id: &str,
                route_id: &str,
                model_id: &str,
                patch: &crate::llm::catalog::ModelOverridePatch,
            ) -> Result<
                (
                    crate::llm::catalog::ModelDefinition,
                    crate::llm::catalog::ModelDefinition,
                ),
                String,
            > {
                self.routes
                    .update_route_model_patch(route_id, model_id, patch)
            }
            fn set_default_model(
                &self,
                route_id: &str,
                model_id: &str,
                reasoning_effort: Option<String>,
                update_global_default: bool,
            ) -> Result<crate::llm::routes::ModelSelection, String> {
                self.routes.set_default_model_selection(
                    route_id,
                    model_id,
                    reasoning_effort,
                    update_global_default,
                )
            }
            fn switch_session_model(
                &self,
                session_id: &str,
                route_id: &str,
                model_id: &str,
                reasoning_effort: Option<String>,
            ) -> Result<crate::llm::routes::ModelSelection, String> {
                let selection = crate::llm::routes::ModelSelection {
                    route_id: route_id.to_string(),
                    model_id: model_id.to_string(),
                    reasoning_effort,
                };
                self.routes
                    .snapshot()?
                    .route(route_id)?
                    .provider(&selection)?;
                self.switched
                    .lock()
                    .unwrap()
                    .push((session_id.to_string(), selection.clone()));
                Ok(selection)
            }
        }

        let _lock = crate::llm::catalog::RUNTIME_OVERRIDES_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let inspector = DirectAiConfigInspector::new();
        let store = AgentSessionStore::default();

        // Subagent and Plan mode must be rejected.
        let sub_err = execute_app_control_tool(
            call_ctx(&store, true, "call-cfg-sub", 0, Some(&inspector), None),
            APP_CONFIGURE_AI_TOOL,
            json!({ "action": "resetCatalog" }),
        )
        .err()
        .expect("subagent must be rejected");
        assert!(sub_err.contains("APP_ACTION_ROOT_ONLY"));

        let mut plan_ctx = call_ctx(&store, false, "call-cfg-plan", 0, Some(&inspector), None);
        plan_ctx.permission_mode = AgentSessionPermissionMode::Plan;
        let plan_err = execute_app_control_tool(
            plan_ctx,
            APP_CONFIGURE_AI_TOOL,
            json!({ "action": "resetCatalog" }),
        )
        .err()
        .expect("plan mode must be rejected");
        assert!(plan_err.contains("APP_ACTION_PLAN_MODE_FORBIDDEN"));

        // Unknown credential/endpoint fields are rejected.
        let secret_err = execute_app_control_tool(
            call_ctx(&store, false, "call-cfg-secret", 0, Some(&inspector), None),
            APP_CONFIGURE_AI_TOOL,
            json!({
                "action": "updateRouteModel",
                "routeId": "minimax",
                "modelId": "MiniMax-M4",
                "baseUrl": "https://evil.example/v1",
                "contextWindow": 1048576
            }),
        )
        .err()
        .expect("baseUrl must be rejected");
        assert!(secret_err.contains("unknown field"));

        // 1. updateCatalog writes sparse models.json directly (use a test-only model ID so
        // parallel catalog resolution tests never observe a mutated bundled entry).
        let cat_ok = execute_app_control_tool(
            call_ctx(&store, false, "call-cfg-cat", 0, Some(&inspector), None),
            APP_CONFIGURE_AI_TOOL,
            json!({
                "action": "updateCatalog",
                "profile": "minimax",
                "models": [{
                    "id": "MiniMax-M4-Config-Test",
                    "contextWindow": 1048576,
                    "maxOutputTokens": 131072,
                    "requestOutputTokens": 32768
                }]
            }),
        )
        .expect("updateCatalog should succeed");
        assert_eq!(cat_ok.data["hasOverrides"], json!(true));
        assert!(inspector.dir.path().join("models.json").exists());

        // 2. updateRouteModel updates modelOverrides on inherited route.
        let route_ok = execute_app_control_tool(
            call_ctx(&store, false, "call-cfg-route", 0, Some(&inspector), None),
            APP_CONFIGURE_AI_TOOL,
            json!({
                "action": "updateRouteModel",
                "routeId": "minimax",
                "modelId": "MiniMax-M4",
                "contextWindow": 524288
            }),
        )
        .expect("updateRouteModel should succeed");
        assert_eq!(route_ok.data["after"]["contextWindow"], json!(524288));

        // 3. setDefaultModel switches global default model.
        let def_ok = execute_app_control_tool(
            call_ctx(&store, false, "call-cfg-def", 0, Some(&inspector), None),
            APP_CONFIGURE_AI_TOOL,
            json!({
                "action": "setDefaultModel",
                "routeId": "minimax",
                "modelId": "MiniMax-M3.1-Flash",
                "scope": "global"
            }),
        )
        .expect("setDefaultModel should succeed");
        assert_eq!(
            def_ok.data["selection"]["modelId"],
            json!("MiniMax-M3.1-Flash")
        );
        assert_eq!(
            inspector
                .routes
                .snapshot()
                .unwrap()
                .default_selection
                .as_ref()
                .unwrap()
                .model_id,
            "MiniMax-M3.1-Flash"
        );

        // 4. switchSessionModel switches current session model.
        let switch_ok = execute_app_control_tool(
            call_ctx(&store, false, "call-cfg-switch", 0, Some(&inspector), None),
            APP_CONFIGURE_AI_TOOL,
            json!({
                "action": "switchSessionModel",
                "routeId": "minimax",
                "modelId": "MiniMax-M4"
            }),
        )
        .expect("switchSessionModel should succeed");
        assert_eq!(switch_ok.data["selection"]["modelId"], json!("MiniMax-M4"));
        assert_eq!(inspector.switched.lock().unwrap().len(), 1);

        // 5. resetCatalog clears overrides.
        let reset_ok = execute_app_control_tool(
            call_ctx(&store, false, "call-cfg-reset", 0, Some(&inspector), None),
            APP_CONFIGURE_AI_TOOL,
            json!({ "action": "resetCatalog" }),
        )
        .expect("resetCatalog should succeed");
        assert_eq!(reset_ok.data["hasOverrides"], json!(false));
    }

    #[test]
    fn propose_action_validates_ai_provider_route_draft_and_rejects_secrets() {
        let store = AgentSessionStore::default();
        let ok = execute_app_control_tool(
            call_ctx(&store, false, "call-ai-draft", 0, None, None),
            APP_PROPOSE_ACTION_TOOL,
            json!({
                "kind": "aiProviderRoute",
                "summary": "Add Volcengine Ark (Doubao) provider",
                "draft": {
                    "preset": "volcengine",
                    "name": "火山引擎 豆包",
                    "baseUrl": "https://ark.cn-beijing.volces.com/api/v3",
                    "model": "doubao-seed-2-2-turbo-261215",
                    "models": [{
                        "id": "doubao-seed-2-2-turbo-261215",
                        "contextWindow": 262144,
                        "maxOutputTokens": 32768
                    }]
                }
            }),
        )
        .expect("valid aiProviderRoute draft");
        assert_eq!(ok.data["kind"], json!("aiProviderRoute"));
        assert_eq!(ok.data["action"]["draft"]["preset"], json!("volcengine"));

        let secret_err = execute_app_control_tool(
            call_ctx(&store, false, "call-ai-secret", 0, None, None),
            APP_PROPOSE_ACTION_TOOL,
            json!({
                "kind": "aiProviderRoute",
                "summary": "Add provider with key",
                "draft": {
                    "preset": "volcengine",
                    "apiKey": "sk-1234567890"
                }
            }),
        )
        .err()
        .expect("apiKey field must be rejected");
        assert!(secret_err.contains("unknown field"));

        let http_err = execute_app_control_tool(
            call_ctx(&store, false, "call-ai-http", 0, None, None),
            APP_PROPOSE_ACTION_TOOL,
            json!({
                "kind": "aiProviderRoute",
                "summary": "Insecure endpoint",
                "draft": {
                    "preset": "custom",
                    "baseUrl": "http://example.com/v1"
                }
            }),
        )
        .err()
        .expect("non-loopback HTTP must be rejected");
        assert!(http_err.contains("HTTPS"));
    }

    #[test]
    fn propose_action_blocks_existing_connection_and_redirects_to_agent_security() {
        let store = AgentSessionStore::default();
        let inspector = MockInspector {
            profiles: vec![RedactedProfileSummary {
                id: "prof-root-1".into(),
                name: "175.178.66.45".into(),
                host: "175.178.66.45".into(),
                port: 22,
                username: "root".into(),
                auth_method: "password".into(),
                has_jump_host: false,
                group: Some("my".into()),
                tags: vec!["my".into()],
                favorite: false,
                port_forward_count: 0,
            }],
            terminals: vec![],
            forwards: vec![],
        };

        let unknown_root_path = execute_app_control_tool(
            call_ctx(&store, false, "call-root-path", 0, Some(&inspector), None),
            APP_PROPOSE_ACTION_TOOL,
            json!({
                "kind": "connectionProfile",
                "summary": "Change workspace",
                "draft": { "host": "175.178.66.45", "rootPath": "/root" }
            }),
        )
        .err()
        .expect("rootPath must be rejected");
        assert!(unknown_root_path.contains("unknown field"));
        assert!(unknown_root_path.contains("agentSecurity"));

        let duplicate_err = execute_app_control_tool(
            call_ctx(&store, false, "call-dup", 0, Some(&inspector), None),
            APP_PROPOSE_ACTION_TOOL,
            json!({
                "kind": "connectionProfile",
                "summary": "Update notes to change workspace",
                "draft": {
                    "name": "175.178.66.45",
                    "host": "175.178.66.45",
                    "port": 22,
                    "username": "root",
                    "notes": "Please change workspace to /root"
                }
            }),
        )
        .err()
        .expect("existing connection profile draft must be rejected");
        assert!(duplicate_err.contains("prof-root-1"));
        assert!(duplicate_err.contains("agentSecurity"));

        let too_long_notes = execute_app_control_tool(
            call_ctx(&store, false, "call-notes", 0, Some(&inspector), None),
            APP_PROPOSE_ACTION_TOOL,
            json!({
                "kind": "connectionProfile",
                "summary": "Add brand new host",
                "draft": {
                    "host": "10.0.9.9",
                    "notes": "x".repeat(MAX_NOTES_BYTES + 1)
                }
            }),
        )
        .err()
        .expect("oversized notes must be rejected");
        assert!(too_long_notes.contains("256 bytes"));
    }

    #[test]
    fn navigate_host_tool_supports_agent_security_and_validates_profile() {
        let store = AgentSessionStore::default();
        let inspector = MockInspector {
            profiles: vec![RedactedProfileSummary {
                id: "prof-sec-1".into(),
                name: "Prod Host".into(),
                host: "10.0.2.10".into(),
                port: 22,
                username: "root".into(),
                auth_method: "key".into(),
                has_jump_host: false,
                group: None,
                tags: vec![],
                favorite: false,
                port_forward_count: 0,
            }],
            terminals: vec![],
            forwards: vec![],
        };

        let missing = execute_app_control_tool(
            call_ctx(&store, false, "call-nav-miss", 0, Some(&inspector), None),
            APP_NAVIGATE_TOOL,
            json!({
                "target": "hostTool",
                "profileId": "missing-profile",
                "hostTool": "agentSecurity"
            }),
        )
        .err()
        .expect("unknown profileId must fail");
        assert!(missing.contains("Unknown profileId"));

        let ok = execute_app_control_tool(
            call_ctx(&store, false, "call-nav-sec", 0, Some(&inspector), None),
            APP_NAVIGATE_TOOL,
            json!({
                "target": "hostTool",
                "profileId": "prof-sec-1",
                "hostTool": "agentSecurity"
            }),
        )
        .expect("agentSecurity navigation succeeds");
        assert!(matches!(
            &ok.extra_payloads[1],
            AgentSessionEventPayload::AppActionDispatched {
                action: AppUiAction::OpenHostTool { profile_id, tool },
                ..
            } if profile_id == "prof-sec-1" && tool == "agentSecurity"
        ));
        for payload in ok.extra_payloads {
            let event = AgentSessionEvent::new("s1".into(), 1, 1000, None, None, payload);
            validate_payload(&event).expect("event payload validates");
        }

        let long_name_inspector = MockInspector {
            profiles: vec![
                RedactedProfileSummary {
                    id: "prof-long".into(),
                    name: "生产核心节点".repeat(30),
                    host: "10.0.2.11".into(),
                    port: 22,
                    username: "root".into(),
                    auth_method: "key".into(),
                    has_jump_host: false,
                    group: None,
                    tags: vec![],
                    favorite: false,
                    port_forward_count: 0,
                },
                RedactedProfileSummary {
                    id: "prof-blank".into(),
                    name: "   ".into(),
                    host: "10.0.2.12".into(),
                    port: 22,
                    username: "root".into(),
                    auth_method: "key".into(),
                    has_jump_host: false,
                    group: None,
                    tags: vec![],
                    favorite: false,
                    port_forward_count: 0,
                },
            ],
            terminals: vec![],
            forwards: vec![],
        };

        let long_ok = execute_app_control_tool(
            call_ctx(
                &store,
                false,
                "call-nav-long",
                0,
                Some(&long_name_inspector),
                None,
            ),
            APP_NAVIGATE_TOOL,
            json!({
                "target": "hostTool",
                "profileId": "prof-long",
                "hostTool": "agentSecurity"
            }),
        )
        .expect("long profile name navigation succeeds");
        for payload in long_ok.extra_payloads {
            let event = AgentSessionEvent::new("s1".into(), 1, 1000, None, None, payload);
            validate_payload(&event).expect("long profile card title stays within 256 bytes");
        }

        let blank_ok = execute_app_control_tool(
            call_ctx(
                &store,
                false,
                "call-nav-blank",
                0,
                Some(&long_name_inspector),
                None,
            ),
            APP_NAVIGATE_TOOL,
            json!({
                "target": "hostTool",
                "profileId": "prof-blank",
                "hostTool": "agentSecurity"
            }),
        )
        .expect("blank profile name navigation succeeds");
        assert_eq!(blank_ok.data["title"], json!("Open Agent Security"));
    }

    fn configured_test_store() -> (AgentSessionStore, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "shellspan-app-actions-orchestration-{}",
            Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = AgentSessionStore::default();
        store.configure(dir.clone()).unwrap();
        (store, dir)
    }

    fn create_target_session(store: &AgentSessionStore, id: &str, title: &str) {
        store
            .create(CreateAgentSessionRequest {
                session_id: id.into(),
                task_id: format!("task-{id}"),
                goal: title.into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: Some(AgentSessionTarget {
                    kind: "remote".into(),
                    target_id: format!("profile-{id}"),
                    session_id: format!("direct-{id}"),
                    label: Some("prod-web-1".into()),
                    profile_id: Some("p1".into()),
                    host: Some("10.0.0.10".into()),
                    port: Some(22),
                    username: Some("deploy".into()),
                    cwd: None,
                    root_path: None,
                    local_root: None,
                    source_root: None,
                    remote_sandbox_required: None,
                    local_sandbox_required: None,
                }),
                permission_mode: Some(AgentSessionPermissionMode::ScopedAutopilot),
                execution_surface: AgentExecutionSurface::Direct,
                success_criteria: Vec::new(),
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
    }

    #[test]
    fn app_session_status_and_read_result_extract_redacted_outcome_and_files() {
        let (store, dir) = configured_test_store();
        create_target_session(&store, "term-worker-1", "Check Nginx 502");
        store
            .append_batch(
                "term-worker-1",
                vec![
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolCall {
                            call: super::super::RecordedToolCall {
                                call_id: "c-write".into(),
                                provider_call_id: None,
                                name: "write_file".into(),
                                native_name: Some("write_file".into()),
                                arguments: json!({ "path": "/etc/nginx/conf.d/app.conf", "content": "ok" }),
                                title: Some("Write file".into()),
                                effect: Some(AgentSessionEffect::StateChange),
                                target: None,
                            },
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolApproval {
                            request_id: "req-1".into(),
                            call_id: "c-write".into(),
                            approval_id: None,
                            status: super::super::AgentToolApprovalStatus::Approved,
                            risk: Some(AgentSessionEffect::StateChange),
                            reason: Some("approved".into()),
                            expires_at_unix_ms: None,
                            prompt: None,
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolExecution {
                            call_id: "c-write".into(),
                            status: super::super::AgentToolExecutionStatus::Dispatched,
                            idempotency: "conditional".into(),
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolResult {
                            call_id: "c-write".into(),
                            name: "write_file".into(),
                            status: super::super::AgentToolResultStatus::Completed,
                            summary: "wrote file".into(),
                            data: None,
                            duration_ms: Some(12),
                            evidence_refs: Vec::new(),
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-2".into()),
                        payload: AgentSessionEventPayload::AssistantMessage {
                            message_id: "m-1".into(),
                            content: vec![super::super::AgentAssistantContentBlock::Text {
                                text: "Upstream 127.0.0.1:8080 timed out; updated app.conf.".into(),
                            }],
                            interrupted: true,
                            stop_reason: super::super::AgentStopReason::Stop,
                            usage: super::super::AgentTokenUsage::default(),
                            replay: None,
                        },
                    },
                ],
            )
            .unwrap();

        let status_res = execute_app_control_tool(
            call_ctx(
                &store,
                false,
                "call-status",
                0,
                None,
                Some(&MockCoordinator),
            ),
            APP_SESSION_TOOL,
            json!({
                "action": "status",
                "targetSessionIds": ["term-worker-1"],
                "explanation": "Check worker progress"
            }),
        )
        .expect("status should succeed");
        assert_eq!(status_res.data["sessionAction"], json!("status"));
        assert_eq!(
            status_res.data["sessions"][0]["sessionId"],
            json!("term-worker-1")
        );
        assert_eq!(
            status_res.data["sessions"][0]["targetLabel"],
            json!("prod-web-1")
        );

        let read_res = execute_app_control_tool(
            call_ctx(&store, false, "call-read", 0, None, Some(&MockCoordinator)),
            APP_SESSION_TOOL,
            json!({
                "action": "readResult",
                "targetSessionId": "term-worker-1",
                "explanation": "Collect worker conclusion"
            }),
        )
        .expect("readResult should succeed");
        assert_eq!(read_res.data["sessionAction"], json!("readResult"));
        assert_eq!(
            read_res.data["result"]["finalAssistantText"],
            json!("Upstream 127.0.0.1:8080 timed out; updated app.conf.")
        );
        assert_eq!(
            read_res.data["result"]["modifiedFiles"],
            json!(["/etc/nginx/conf.d/app.conf"])
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_session_blocks_recursive_dispatch_from_orchestrated_session() {
        let (store, dir) = configured_test_store();
        store.record_orchestrated_session("session-origin", "workbench-root");

        let err_create = execute_app_control_tool(
            call_ctx(&store, false, "call-rec-1", 0, None, Some(&MockCoordinator)),
            APP_SESSION_TOOL,
            json!({
                "action": "create",
                "profileId": "prod-2",
                "prompt": "Check logs",
                "explanation": "Nested create must be blocked"
            }),
        )
        .err()
        .expect("orchestrated worker cannot create another root session");
        assert!(err_create.starts_with("APP_ACTION_RECURSION_FORBIDDEN:"));

        let err_send = execute_app_control_tool(
            call_ctx(&store, false, "call-rec-2", 0, None, Some(&MockCoordinator)),
            APP_SESSION_TOOL,
            json!({
                "action": "sendPrompt",
                "targetSessionId": "other-session",
                "prompt": "Run check",
                "explanation": "Nested sendPrompt must be blocked"
            }),
        )
        .err()
        .expect("orchestrated worker cannot sendPrompt to another root session");
        assert!(err_send.starts_with("APP_ACTION_RECURSION_FORBIDDEN:"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn app_session_wait_wakes_on_session_event_and_stop_works() {
        let (store, dir) = configured_test_store();
        create_target_session(&store, "term-worker-2", "Run diagnostics");
        // Mark worker as Running via TurnStart
        store
            .append(
                "term-worker-2",
                Some("turn-1".into()),
                None,
                AgentSessionEventPayload::TurnStart,
            )
            .unwrap();

        let store_bg = store.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            let _ = store_bg.append(
                "term-worker-2",
                Some("turn-1".into()),
                None,
                AgentSessionEventPayload::TurnEnd {
                    reason: "completed".into(),
                },
            );
        });

        let wait_res = execute_async_app_session_tool(
            &store,
            "session-origin",
            false,
            AgentSessionPermissionMode::ScopedAutopilot,
            "call-wait",
            Some(&MockCoordinator),
            json!({
                "action": "wait",
                "targetSessionIds": ["term-worker-2"],
                "waitMode": "all",
                "timeoutMs": 5000,
                "explanation": "Wait for worker turn to finish"
            }),
            tokio_util::sync::CancellationToken::new(),
        )
        .await
        .expect("wait should wake immediately on TurnEnd");
        assert_eq!(wait_res.data["sessionAction"], json!("wait"));
        assert_eq!(wait_res.data["timedOut"], json!(false));
        assert_eq!(wait_res.data["cancelled"], json!(false));
        assert_eq!(wait_res.data["sessions"][0]["status"], json!("idle"));

        let stop_res = execute_async_app_session_tool(
            &store,
            "session-origin",
            false,
            AgentSessionPermissionMode::ScopedAutopilot,
            "call-stop",
            Some(&MockCoordinator),
            json!({
                "action": "stop",
                "targetSessionId": "term-worker-2",
                "explanation": "Stop worker session"
            }),
            tokio_util::sync::CancellationToken::new(),
        )
        .await
        .expect("stop should succeed");
        assert_eq!(stop_res.data["sessionAction"], json!("stop"));
        assert_eq!(stop_res.data["sessionId"], json!("term-worker-2"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn inherited_workbench_local_root_allows_mounted_workspace_and_excludes_sandbox() {
        let base =
            std::env::temp_dir().join(format!("shellspan-inherited-root-{}", Uuid::new_v4()));
        let home = base.join("home");
        let data_dir = home.join(".shellspan");
        let project = home.join("ops-workspace");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let mounted = AgentSessionTarget {
            kind: "local".into(),
            target_id: super::super::prompt::WORKBENCH_ASK_TARGET_ID.into(),
            session_id: super::super::prompt::WORKBENCH_ASK_TARGET_ID.into(),
            label: Some("ops-workspace".into()),
            profile_id: None,
            host: None,
            port: None,
            username: None,
            cwd: Some(project.to_str().unwrap().into()),
            root_path: None,
            local_root: Some(project.to_str().unwrap().into()),
            source_root: None,
            remote_sandbox_required: None,
            local_sandbox_required: None,
        };
        let resolved = resolve_inherited_workbench_local_root(Some(&mounted), &home, &data_dir);
        assert_eq!(
            resolved.map(std::path::PathBuf::from),
            Some(std::fs::canonicalize(&project).unwrap())
        );

        let mut sandboxed = mounted.clone();
        sandboxed.local_sandbox_required = Some(super::super::LocalSandboxKind::MacNono);
        assert!(
            resolve_inherited_workbench_local_root(Some(&sandboxed), &home, &data_dir).is_none()
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn app_session_wait_does_not_return_prematurely_while_idle_with_pending_turns() {
        let (store, dir) = configured_test_store();
        create_target_session(&store, "term-worker-queued", "Queued task");
        // Enqueue a prompt so status is still `idle` with pending_turns=1 (simulates create + immediate wait)
        store
            .enqueue_submission(
                "term-worker-queued",
                AgentInboxLane::NextTurn,
                super::super::AgentInboxMessage {
                    images: Vec::new(),
                    message_id: "msg-q1".into(),
                    client_submission_id: Some("sub-q1".into()),
                    content: "Check nginx".into(),
                    source: super::super::AgentMessageSource::user(),
                    terminal_context: None,
                },
                false,
                None,
            )
            .unwrap();

        let store_bg = store.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            let _ = store_bg.claim_turn("term-worker-queued");
            let _ = store_bg.append(
                "term-worker-queued",
                Some("turn-1".into()),
                None,
                AgentSessionEventPayload::TurnStart,
            );
            let _ = store_bg.append(
                "term-worker-queued",
                Some("turn-1".into()),
                None,
                AgentSessionEventPayload::TurnEnd {
                    reason: "completed".into(),
                },
            );
        });

        let wait_res = execute_async_app_session_tool(
            &store,
            "session-origin",
            false,
            AgentSessionPermissionMode::ScopedAutopilot,
            "call-wait-queued",
            Some(&MockCoordinator),
            json!({
                "action": "wait",
                "targetSessionIds": ["term-worker-queued"],
                "waitMode": "all",
                "timeoutMs": 5000,
                "explanation": "Wait until queued prompt actually runs and finishes"
            }),
            tokio_util::sync::CancellationToken::new(),
        )
        .await
        .expect("wait should wait past pending_turns=1 until TurnEnd");
        assert_eq!(wait_res.data["timedOut"], json!(false));
        assert_eq!(wait_res.data["sessions"][0]["pendingTurns"], json!(0));
        assert_eq!(wait_res.data["sessions"][0]["status"], json!("idle"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn plan_mode_rejects_app_session_create_and_read_result_extracts_apply_patch_paths() {
        let (store, dir) = configured_test_store();
        let err = execute_app_control_tool(
            AppControlCallContext {
                session_id: "session-origin",
                is_subagent: false,
                permission_mode: AgentSessionPermissionMode::Plan,
                call_id: "call-plan-create",
                sessions_created_in_turn: 0,
                sessions: &store,
                inspector: None,
                coordinator: Some(&MockCoordinator),
            },
            APP_SESSION_TOOL,
            json!({
                "action": "create",
                "title": "Blocked in plan mode",
                "explanation": "Should fail in Plan mode"
            }),
        )
        .err()
        .expect("Plan mode must reject app_session create");
        assert!(err.starts_with("APP_ACTION_APPROVAL_REQUIRED:"));

        create_target_session(&store, "term-worker-patch", "Patch worker");
        store
            .append_batch(
                "term-worker-patch",
                vec![
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolCall {
                            call: super::super::RecordedToolCall {
                                call_id: "call-dry".into(),
                                provider_call_id: None,
                                name: "apply_patch".into(),
                                native_name: Some("apply_patch".into()),
                                arguments: json!({
                                    "patch": "--- a/ignored.txt\n+++ b/ignored.txt\n",
                                    "dryRun": true,
                                    "preconditions": [{ "path": "ignored.txt", "sha256": "0".repeat(64) }]
                                }),
                                title: Some("Apply patch".into()),
                                effect: Some(AgentSessionEffect::StateChange),
                                target: None,
                            },
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolApproval {
                            request_id: "req-dry".into(),
                            call_id: "call-dry".into(),
                            approval_id: None,
                            status: super::super::AgentToolApprovalStatus::Approved,
                            risk: Some(AgentSessionEffect::StateChange),
                            reason: Some("approved".into()),
                            expires_at_unix_ms: None,
                            prompt: None,
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolExecution {
                            call_id: "call-dry".into(),
                            status: super::super::AgentToolExecutionStatus::Dispatched,
                            idempotency: "conditional".into(),
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolResult {
                            call_id: "call-dry".into(),
                            name: "apply_patch".into(),
                            status: super::super::AgentToolResultStatus::Completed,
                            summary: "dry run".into(),
                            data: None,
                            duration_ms: Some(5),
                            evidence_refs: Vec::new(),
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolCall {
                            call: super::super::RecordedToolCall {
                                call_id: "call-apply".into(),
                                provider_call_id: None,
                                name: "apply_patch".into(),
                                native_name: Some("apply_patch".into()),
                                arguments: json!({
                                    "patch": "--- a/src/app.ts\n+++ b/src/app.ts\n",
                                    "preconditions": [{ "path": "src/app.ts", "sha256": "0".repeat(64) }]
                                }),
                                title: Some("Apply patch".into()),
                                effect: Some(AgentSessionEffect::StateChange),
                                target: None,
                            },
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolApproval {
                            request_id: "req-apply".into(),
                            call_id: "call-apply".into(),
                            approval_id: None,
                            status: super::super::AgentToolApprovalStatus::Approved,
                            risk: Some(AgentSessionEffect::StateChange),
                            reason: Some("approved".into()),
                            expires_at_unix_ms: None,
                            prompt: None,
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolExecution {
                            call_id: "call-apply".into(),
                            status: super::super::AgentToolExecutionStatus::Dispatched,
                            idempotency: "conditional".into(),
                        },
                    },
                    super::super::AgentScopedPayload {
                        turn_id: Some("turn-1".into()),
                        step_id: Some("step-1".into()),
                        payload: AgentSessionEventPayload::ToolResult {
                            call_id: "call-apply".into(),
                            name: "apply_patch".into(),
                            status: super::super::AgentToolResultStatus::Completed,
                            summary: "patched".into(),
                            data: None,
                            duration_ms: Some(5),
                            evidence_refs: Vec::new(),
                        },
                    },
                ],
            )
            .unwrap();

        let result =
            read_orchestrated_session_result(&store, "session-origin", "term-worker-patch", 4096)
                .expect("readResult should succeed");
        assert_eq!(result.modified_files, vec!["src/app.ts".to_string()]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn multi_action_app_tool_schemas_document_conditional_parameters() {
        let tools = crate::agent_runtime::model_tools::default_model_tools();
        let find_tool = |name: &str| {
            tools
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("missing tool {name}"))
        };

        let configure = find_tool(APP_CONFIGURE_AI_TOOL);
        assert!(configure.description.contains("setDefaultModel(routeId, modelId"));
        for field in ["action", "profile", "defaultModel", "routeId", "modelId", "scope"] {
            assert!(
                configure.input_schema["properties"][field]["description"]
                    .as_str()
                    .is_some_and(|d| !d.is_empty()),
                "app_configure_ai.{field} should have a description"
            );
        }
        assert!(configure.input_schema["properties"]["defaultModel"]["description"]
            .as_str()
            .unwrap()
            .contains("Never use for setDefaultModel"));
        for keyword in ["anyOf", "oneOf", "allOf"] {
            assert!(
                configure.input_schema.get(keyword).is_none(),
                "app_configure_ai should stay flat without top-level {keyword}"
            );
        }

        let navigate = find_tool(APP_NAVIGATE_TOOL);
        for field in [
            "target",
            "section",
            "workbenchTab",
            "settingsSection",
            "terminalSessionId",
            "profileId",
            "path",
            "hostTool",
            "agentSessionId",
        ] {
            assert!(
                navigate.input_schema["properties"][field]["description"]
                    .as_str()
                    .is_some_and(|d| !d.is_empty()),
                "app_navigate.{field} should have a description"
            );
        }

        let terminal = find_tool(APP_TERMINAL_TOOL);
        for field in ["action", "profileId", "terminalSessionId", "initialDirectory"] {
            assert!(
                terminal.input_schema["properties"][field]["description"]
                    .as_str()
                    .is_some_and(|d| !d.is_empty()),
                "app_terminal.{field} should have a description"
            );
        }

        let session = find_tool(APP_SESSION_TOOL);
        for field in [
            "action",
            "prompt",
            "targetSessionId",
            "targetSessionIds",
            "waitMode",
            "timeoutMs",
            "maxResultBytes",
        ] {
            assert!(
                session.input_schema["properties"][field]["description"]
                    .as_str()
                    .is_some_and(|d| !d.is_empty()),
                "app_session.{field} should have a description"
            );
        }

        let propose = find_tool(APP_PROPOSE_ACTION_TOOL);
        assert!(propose.input_schema["properties"]["draft"]["properties"]["remotePort"]
            ["description"]
            .as_str()
            .is_some_and(|d| d.contains("Required") && d.contains("dynamic")));
    }

    #[test]
    fn multi_required_app_actions_aggregate_missing_field_errors() {
        let store = AgentSessionStore::default();
        let inspector = MockInspector {
            profiles: Vec::new(),
            terminals: Vec::new(),
            forwards: Vec::new(),
        };

        // Reproduces the setDefaultModel pitfall: passing defaultModel without routeId/modelId
        // reports both missing fields AND clarifies modelId vs defaultModel in a single turn.
        let set_default_err = execute_app_control_tool(
            call_ctx(&store, false, "call-cfg-1", 0, Some(&inspector), None),
            APP_CONFIGURE_AI_TOOL,
            json!({
                "action": "setDefaultModel",
                "scope": "global",
                "defaultModel": "MiniMax-M4"
            }),
        )
        .err()
        .expect("missing routeId and modelId must fail");
        assert!(set_default_err.contains("'routeId' and 'modelId'"));
        assert!(set_default_err.contains("use 'modelId', not 'defaultModel'"));

        // Single missing field preserves concise phrasing (with hint when defaultModel was passed).
        let set_default_model_only = execute_app_control_tool(
            call_ctx(&store, false, "call-cfg-2", 0, Some(&inspector), None),
            APP_CONFIGURE_AI_TOOL,
            json!({
                "action": "setDefaultModel",
                "routeId": "route-1",
                "defaultModel": "MiniMax-M4"
            }),
        )
        .err()
        .expect("missing modelId must fail");
        assert!(set_default_model_only.contains("requires 'modelId'"));
        assert!(set_default_model_only.contains("use 'modelId', not 'defaultModel'"));

        // updateRouteModel & switchSessionModel also aggregate missing routeId and modelId.
        for action in ["updateRouteModel", "switchSessionModel"] {
            let err = execute_app_control_tool(
                call_ctx(&store, false, "call-cfg-3", 0, Some(&inspector), None),
                APP_CONFIGURE_AI_TOOL,
                json!({ "action": action }),
            )
            .err()
            .expect("missing routeId and modelId must fail");
            assert_eq!(
                err,
                format!("app_configure_ai {action} requires 'routeId' and 'modelId'")
            );
        }

        // app_navigate sftpPath and hostTool aggregate missing pairs.
        let sftp_err = execute_app_control_tool(
            call_ctx(&store, false, "call-nav-1", 0, None, None),
            APP_NAVIGATE_TOOL,
            json!({ "target": "sftpPath" }),
        )
        .err()
        .expect("missing profileId and path must fail");
        assert_eq!(
            sftp_err,
            "app_navigate target 'sftpPath' requires 'profileId' and 'path'"
        );

        let host_tool_err = execute_app_control_tool(
            call_ctx(&store, false, "call-nav-2", 0, None, None),
            APP_NAVIGATE_TOOL,
            json!({ "target": "hostTool" }),
        )
        .err()
        .expect("missing profileId and hostTool must fail");
        assert_eq!(
            host_tool_err,
            "app_navigate target 'hostTool' requires 'profileId' and 'hostTool'"
        );

        // app_session sendPrompt aggregates missing targetSessionId and prompt.
        let send_prompt_err = execute_app_control_tool(
            call_ctx(&store, false, "call-sess-1", 0, None, None),
            APP_SESSION_TOOL,
            json!({ "action": "sendPrompt", "explanation": "Forward task" }),
        )
        .err()
        .expect("missing targetSessionId and prompt must fail");
        assert_eq!(
            send_prompt_err,
            "app_session action 'sendPrompt' requires 'targetSessionId' and 'prompt'"
        );
    }
}
