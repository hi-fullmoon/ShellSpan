//! Exact model facts. No URL, prefix, case folding or context-name inference here.
use super::config::{AiProviderConfig, AiProviderKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{LazyLock, RwLock},
};

pub(crate) const CATALOG_OVERRIDES_KEY: &str = "llm.catalogOverrides.v1";
pub(crate) const MODELS_CONFIG_SCHEMA_REF: &str = "./cache/models.schema.json";
const CATALOG_OVERRIDES_SCHEMA_JSON: &str =
    include_str!("../../../protocol/llm/catalog-overrides.schema.json");

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelOverridePatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calling: Option<Support>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_input: Option<Support>,
}

impl ModelOverridePatch {
    fn is_empty(&self) -> bool {
        self.display_name.is_none()
            && self.context_window.is_none()
            && self.max_output_tokens.is_none()
            && self.request_output_tokens.is_none()
            && self.tool_calling.is_none()
            && self.image_input.is_none()
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PresetCatalogOverrideFile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub models: BTreeMap<String, ModelOverridePatch>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CatalogOverridesFile {
    #[serde(rename = "$schema", default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub schema_version: u32,
    #[serde(default)]
    pub presets: BTreeMap<String, PresetCatalogOverrideFile>,
}

impl Default for CatalogOverridesFile {
    fn default() -> Self {
        Self {
            schema: Some(MODELS_CONFIG_SCHEMA_REF.to_string()),
            schema_version: 1,
            presets: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PresetCatalogOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub models: BTreeMap<String, ModelDefinition>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CatalogOverridesDocument {
    pub schema_version: u32,
    #[serde(default)]
    pub presets: BTreeMap<String, PresetCatalogOverride>,
}

impl Default for CatalogOverridesDocument {
    fn default() -> Self {
        Self {
            schema_version: 1,
            presets: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogDefaultsSnapshot {
    pub has_overrides: bool,
    pub override_model_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema_path: Option<String>,
    pub config_exists: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load_error: Option<String>,
    pub defaults: BTreeMap<String, String>,
    pub overrides: CatalogOverridesDocument,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CatalogOverrideModelInput {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calling: Option<Support>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_input: Option<Support>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CatalogOverrideApplyInput {
    pub profile: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default)]
    pub models: Vec<CatalogOverrideModelInput>,
}

#[derive(Debug, Clone, Default)]
struct RuntimeOverridesState {
    resolved: CatalogOverridesDocument,
    file: CatalogOverridesFile,
    config_path: Option<PathBuf>,
    schema_path: Option<PathBuf>,
    load_error: Option<String>,
}

static RUNTIME_OVERRIDES: LazyLock<RwLock<RuntimeOverridesState>> =
    LazyLock::new(|| RwLock::new(RuntimeOverridesState::default()));

#[cfg(test)]
pub(crate) static RUNTIME_OVERRIDES_TEST_LOCK: LazyLock<std::sync::Mutex<()>> =
    LazyLock::new(|| std::sync::Mutex::new(()));

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Support {
    Supported,
    Unsupported,
    Unknown,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ReasoningEncoding {
    None,
    Responses,
    EnableThinking,
    Thinking,
    Adaptive,
    ThinkingEffort,
    Effort,
    Ollama,
    AnthropicAdaptive,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Compat {
    pub protocol: AiProviderKind,
    pub cumulative_stream: bool,
    pub supports_stream_usage: bool,
    pub native_reasoning: bool,
    pub split_reasoning: bool,
    pub replay_reasoning_content: bool,
    pub think_tag_fallback: bool,
    pub parallel_tool_calls: bool,
    pub strict_schema: bool,
    pub preserves_reasoning_across_turns: bool,
    pub reasoning_encoding: ReasoningEncoding,
    pub clear_thinking: bool,
    pub default_thinking: bool,
}

/// Model-local differences from the preset wire contract. The adapter protocol
/// is route-owned and therefore cannot be overridden by a model entry.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompatOverride {
    cumulative_stream: Option<bool>,
    supports_stream_usage: Option<bool>,
    native_reasoning: Option<bool>,
    split_reasoning: Option<bool>,
    replay_reasoning_content: Option<bool>,
    think_tag_fallback: Option<bool>,
    parallel_tool_calls: Option<bool>,
    strict_schema: Option<bool>,
    preserves_reasoning_across_turns: Option<bool>,
    reasoning_encoding: Option<ReasoningEncoding>,
    clear_thinking: Option<bool>,
    default_thinking: Option<bool>,
}

impl Compat {
    fn with_override(&self, value: &CompatOverride) -> Self {
        Self {
            protocol: self.protocol,
            cumulative_stream: value.cumulative_stream.unwrap_or(self.cumulative_stream),
            supports_stream_usage: value
                .supports_stream_usage
                .unwrap_or(self.supports_stream_usage),
            native_reasoning: value.native_reasoning.unwrap_or(self.native_reasoning),
            split_reasoning: value.split_reasoning.unwrap_or(self.split_reasoning),
            replay_reasoning_content: value
                .replay_reasoning_content
                .unwrap_or(self.replay_reasoning_content),
            think_tag_fallback: value.think_tag_fallback.unwrap_or(self.think_tag_fallback),
            parallel_tool_calls: value
                .parallel_tool_calls
                .unwrap_or(self.parallel_tool_calls),
            strict_schema: value.strict_schema.unwrap_or(self.strict_schema),
            preserves_reasoning_across_turns: value
                .preserves_reasoning_across_turns
                .unwrap_or(self.preserves_reasoning_across_turns),
            reasoning_encoding: value.reasoning_encoding.unwrap_or(self.reasoning_encoding),
            clear_thinking: value.clear_thinking.unwrap_or(self.clear_thinking),
            default_thinking: value.default_thinking.unwrap_or(self.default_thinking),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReasoningOption {
    pub id: String,
    pub display_name: String,
    /// Missing uses `id`, explicit null omits the provider reasoning field, and
    /// a value supplies the provider's spelling for this selector value.
    #[serde(
        default,
        deserialize_with = "deserialize_present_optional_value",
        skip_serializing_if = "Option::is_none"
    )]
    pub wire_value: Option<Option<Value>>,
}

fn deserialize_present_optional_value<'de, D>(
    deserializer: D,
) -> Result<Option<Option<Value>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<Value>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct VisionBudget {
    pub max_request_images: usize,
    pub max_request_image_bytes: u64,
    pub reserved_tokens_per_image: u64,
    pub image_token_budget_policy: String,
}

/// Full explicit declaration, also usable to replace an exact built-in entry.
/// All capacities and support states are required: absence never grants tools/images.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelDefinition {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub context_window: u64,
    pub max_output_tokens: u64,
    /// Explicit per-request output allowance; omission uses the capacity policy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_output_tokens: Option<u64>,
    pub tool_calling: Support,
    pub text_input: Support,
    pub image_input: Support,
    pub reasoning: Vec<ReasoningOption>,
    pub compat: Compat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vision: Option<VisionBudget>,
}

impl ModelDefinition {
    pub(crate) fn output_token_budget(&self) -> u64 {
        self.request_output_tokens.unwrap_or_else(|| {
            self.max_output_tokens
                .min(16_384)
                .min((self.context_window / 8).max(1))
        })
    }
}

/// Built-in catalog entry. Model facts stay explicit while provider protocol
/// behavior inherits from the preset and names only model-local differences.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CatalogModelDefinition {
    #[serde(default)]
    display_name: Option<String>,
    context_window: u64,
    max_output_tokens: u64,
    tool_calling: Support,
    text_input: Support,
    image_input: Support,
    reasoning: Vec<ReasoningOption>,
    #[serde(default)]
    compat: CompatOverride,
    #[serde(default)]
    vision: Option<VisionBudget>,
}

impl CatalogModelDefinition {
    fn resolve(&self, preset: &Compat) -> ModelDefinition {
        ModelDefinition {
            display_name: self.display_name.clone(),
            context_window: self.context_window,
            max_output_tokens: self.max_output_tokens,
            request_output_tokens: None,
            tool_calling: self.tool_calling,
            text_input: self.text_input,
            image_input: self.image_input,
            reasoning: self.reasoning.clone(),
            compat: preset.with_override(&self.compat),
            vision: self.vision.clone(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Preset {
    kind: AiProviderKind,
    #[serde(default)]
    default_model: Option<String>,
    compat: Compat,
    models: BTreeMap<String, CatalogModelDefinition>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    version: u32,
    policy: String,
    presets: BTreeMap<String, Preset>,
}
static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    let value: Catalog = serde_json::from_str(include_str!("../../../protocol/llm/catalog.json"))
        .expect("typed LLM catalog");
    assert_eq!(value.version, 1);
    assert!(!value.policy.is_empty());
    for preset in value.presets.values() {
        assert_eq!(preset.kind, preset.compat.protocol);
        match &preset.default_model {
            Some(default_model) => assert!(
                preset.models.contains_key(default_model),
                "preset defaultModel must exist in preset models: {default_model}"
            ),
            None => assert!(
                preset.models.is_empty(),
                "preset with built-in models must declare defaultModel"
            ),
        }
        for (id, model) in &preset.models {
            validate_definition(id, &model.resolve(&preset.compat), preset.kind)
                .expect("valid catalog model");
        }
    }
    value
});

fn catalog_model<'a>(model: &str, preset: &'a Preset) -> Option<&'a CatalogModelDefinition> {
    preset.models.get(model)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResolvedModel {
    pub catalog_version: u32,
    pub route_id: String,
    pub provider_id: String,
    pub profile: String,
    pub kind: AiProviderKind,
    pub model_id: String,
    pub source: &'static str,
    pub capacity_policy: &'static str,
    #[serde(skip)]
    pub endpoint: reqwest::Url,
    #[serde(flatten)]
    pub definition: ModelDefinition,
}
impl std::ops::Deref for ResolvedModel {
    type Target = ModelDefinition;
    fn deref(&self) -> &Self::Target {
        &self.definition
    }
}

pub(crate) fn profile_id(provider: &AiProviderConfig) -> Result<&str, String> {
    if provider.profile.is_empty() {
        return Err("UNKNOWN_PROFILE: Provider profile is required".into());
    }
    Ok(&provider.profile)
}

pub(crate) fn validate_profile(provider: &AiProviderConfig) -> Result<(), String> {
    let profile = profile_id(provider)?;
    let preset = CATALOG
        .presets
        .get(profile)
        .ok_or("UNKNOWN_PROFILE: Unknown provider profile")?;
    if preset.kind != provider.kind {
        return Err("UNSUPPORTED_OPTION: Provider profile does not match protocol".into());
    }
    Ok(())
}

/// Runtime admission policy, separate from capability resolution so existing
/// invalid budget settings can still be loaded and corrected in the editor.
pub(crate) fn model_input_token_budget(
    context_window: u64,
    output_tokens: u64,
) -> Result<(u64, u64), String> {
    let safety_tokens = (context_window / 20).max(1_024);
    let input_tokens = context_window
        .checked_sub(output_tokens)
        .and_then(|remaining| remaining.checked_sub(safety_tokens))
        .filter(|remaining| *remaining >= 2)
        .ok_or_else(|| format!("INVALID_MODEL_TOKEN_BUDGET: context window {context_window}, request output budget {output_tokens}, and safety reserve {safety_tokens} leave no usable input budget; reduce the request output budget or increase the context window"))?;
    Ok((safety_tokens, input_tokens))
}

pub(crate) fn validate_definition(
    id: &str,
    d: &ModelDefinition,
    kind: AiProviderKind,
) -> Result<(), String> {
    if id.is_empty() || id.trim() != id {
        return Err("UNKNOWN_MODEL: model ID must be nonempty and exact".into());
    }
    if d.display_name
        .as_ref()
        .is_some_and(|name| name.trim().is_empty())
    {
        return Err("UNSUPPORTED_OPTION: model display name must be nonempty".into());
    }
    // IPC token counts must remain exact JavaScript integers; runtime input
    // admission checks the independent output and safety reservations.
    if d.context_window == 0
        || d.context_window > 9_007_199_254_740_991
        || d.max_output_tokens == 0
        || d.max_output_tokens > 9_007_199_254_740_991
    {
        return Err("UNSUPPORTED_OPTION: token counts must be positive exact JSON integers".into());
    }
    if d.request_output_tokens
        .is_some_and(|tokens| tokens == 0 || tokens > d.max_output_tokens)
    {
        return Err("UNSUPPORTED_OPTION: request output budget must be positive and no greater than model output capacity".into());
    }
    let c = &d.compat;
    if c.protocol != kind {
        return Err("UNSUPPORTED_OPTION: compat protocol mismatch".into());
    }
    use ReasoningEncoding::*;
    let valid_encoding = match kind {
        AiProviderKind::OpenAi => matches!(c.reasoning_encoding, None | Responses),
        AiProviderKind::Ollama => matches!(c.reasoning_encoding, None | Ollama),
        AiProviderKind::OpenAiCompatible => matches!(
            c.reasoning_encoding,
            None | EnableThinking | Thinking | Adaptive | ThinkingEffort | Effort
        ),
        AiProviderKind::AnthropicMessages => {
            matches!(c.reasoning_encoding, None | AnthropicAdaptive)
        }
    };
    if !valid_encoding
        || (c.reasoning_encoding == None && !d.reasoning.is_empty())
        || (!c.native_reasoning && !d.reasoning.is_empty())
    {
        return Err("UNSUPPORTED_OPTION: incompatible reasoning encoding".into());
    }
    if kind != AiProviderKind::OpenAiCompatible
        && (c.cumulative_stream || c.split_reasoning || c.clear_thinking || c.default_thinking)
    {
        return Err("UNSUPPORTED_OPTION: chat compatibility requires chat-completions".into());
    }
    if kind == AiProviderKind::Ollama
        && (c.strict_schema
            || c.parallel_tool_calls
            || c.replay_reasoning_content
            || !c.supports_stream_usage)
    {
        return Err("UNSUPPORTED_OPTION: unsupported Ollama compatibility switch".into());
    }
    if kind == AiProviderKind::OpenAi
        && (!c.native_reasoning
            || c.replay_reasoning_content
            || c.think_tag_fallback
            || !c.supports_stream_usage)
    {
        return Err("UNSUPPORTED_OPTION: unsupported Responses compatibility switch".into());
    }
    if kind == AiProviderKind::AnthropicMessages
        && (c.cumulative_stream
            || !c.supports_stream_usage
            || !c.native_reasoning
            || c.split_reasoning
            || c.replay_reasoning_content
            || c.think_tag_fallback
            || !c.parallel_tool_calls
            || c.strict_schema
            || !c.preserves_reasoning_across_turns
            || c.clear_thinking
            || c.default_thinking)
    {
        return Err(
            "UNSUPPORTED_OPTION: unsupported Anthropic Messages compatibility switch".into(),
        );
    }
    if (c.clear_thinking || c.default_thinking)
        && !matches!(c.reasoning_encoding, Thinking | ThinkingEffort)
    {
        return Err("UNSUPPORTED_OPTION: thinking retention requires a thinking encoding".into());
    }
    let mut ids = std::collections::HashSet::new();
    for option in &d.reasoning {
        if option.id.is_empty()
            || option.display_name.trim().is_empty()
            || !ids.insert(&option.id)
            || !option
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err("UNSUPPORTED_OPTION: invalid or duplicate reasoning ID".into());
        }
    }
    if (d.image_input == Support::Supported) != d.vision.is_some() {
        return Err("UNSUPPORTED_OPTION: supported images require an explicit budget".into());
    }
    if let Some(v) = &d.vision {
        // Current immutable projection supports PNG on all three extracted adapters.
        if v.max_request_images == 0
            || v.max_request_images > 20
            || v.max_request_image_bytes == 0
            || v.max_request_image_bytes > 20 * 1024 * 1024
            || v.reserved_tokens_per_image == 0
            || v.reserved_tokens_per_image > d.context_window
            || v.image_token_budget_policy.trim().is_empty()
        {
            return Err("UNSUPPORTED_OPTION: invalid image budget".into());
        }
    }
    Ok(())
}

pub(crate) fn resolve(provider: &AiProviderConfig) -> Result<ResolvedModel, String> {
    validate_profile(provider)?;
    let profile = profile_id(provider)?;
    let (definition, from_override) = match provider.model_definition.as_ref() {
        Some(definition) => (definition.clone(), false),
        None => {
            let override_def = RUNTIME_OVERRIDES.read().ok().and_then(|guard| {
                guard
                    .resolved
                    .presets
                    .get(profile)
                    .and_then(|p| p.models.get(&provider.model).cloned())
            });
            match override_def {
                Some(definition) => (definition, true),
                None => (
                    catalog_model(&provider.model, &CATALOG.presets[profile])
                        .map(|model| model.resolve(&CATALOG.presets[profile].compat))
                        .ok_or_else(|| {
                            format!(
                                "UNKNOWN_MODEL: declare capacities and capabilities for {profile}/{}",
                                provider.model
                            )
                        })?,
                    false,
                ),
            }
        }
    };
    validate_definition(&provider.model, &definition, provider.kind)?;
    if let Some(effort) = &provider.reasoning_effort {
        let id = serde_json::to_value(effort).expect("reasoning ID");
        if !definition.reasoning.iter().any(|o| id == o.id) {
            return Err(format!(
                "UNSUPPORTED_REASONING_EFFORT: Unsupported reasoning option for {profile}/{}",
                provider.model
            ));
        }
    }
    Ok(ResolvedModel {
        catalog_version: CATALOG.version,
        route_id: provider.id.clone(),
        provider_id: provider.id.clone(),
        profile: profile.into(),
        kind: provider.kind,
        model_id: provider.model.clone(),
        source: if provider.model_definition.is_some() || from_override {
            "userDeclaration"
        } else {
            "builtinCatalog"
        },
        capacity_policy: if profile == "anthropic" {
            "providerPublished2026-09-05"
        } else {
            "conservativeApplicationBudget"
        },
        endpoint: super::config::endpoint_url(
            provider,
            match provider.kind {
                AiProviderKind::OpenAi => "responses",
                AiProviderKind::OpenAiCompatible => "chat/completions",
                AiProviderKind::Ollama => "api/chat",
                AiProviderKind::AnthropicMessages => "messages",
            },
        )?,
        definition,
    })
}

/// Summary generation has its own output policy; the user's selected model is unchanged.
pub(crate) fn compaction_provider(provider: &AiProviderConfig) -> Result<AiProviderConfig, String> {
    let model = resolve(provider)?;
    let mut summary = provider.clone();
    summary.reasoning_effort = ["off", "none", "minimal", "low"]
        .iter()
        .find_map(|id| model.reasoning.iter().find(|option| option.id == *id))
        .map(|option| option.id.clone())
        .or_else(|| provider.reasoning_effort.clone());
    let mut definition = model.definition.clone();
    definition.request_output_tokens = Some(model.output_token_budget().min(2048));
    summary.model_definition = Some(definition);
    resolve(&summary)?;
    Ok(summary)
}

pub(crate) fn apply_reasoning(
    body: &mut Value,
    model: &ResolvedModel,
    effort: Option<super::config::AiReasoningEffort>,
) {
    let c = &model.compat;
    if c.default_thinking {
        body["thinking"] = json!({"type":"enabled", "clear_thinking": !c.clear_thinking});
    }
    let Some(effort) = effort else {
        return;
    };
    let wire_value = model
        .reasoning
        .iter()
        .find(|o| o.id == effort)
        .and_then(|o| o.wire_value.clone());
    let effort = match wire_value {
        Some(std::option::Option::None) => return,
        Some(Some(value)) => value,
        std::option::Option::None => Value::String(effort),
    };
    let enabled = effort != "off" && effort != "none";
    use ReasoningEncoding::*;
    match c.reasoning_encoding {
        Responses => body["reasoning"] = json!({"effort":effort}),
        EnableThinking => body["enable_thinking"] = json!(enabled),
        Thinking | Adaptive | ThinkingEffort => {
            body["thinking"] = json!({"type": if !enabled {"disabled"} else if c.reasoning_encoding == Adaptive {"adaptive"} else {"enabled"}});
            if c.clear_thinking {
                body["thinking"]["clear_thinking"] = json!(false);
            }
            if enabled && c.reasoning_encoding == ThinkingEffort {
                body["reasoning_effort"] = effort;
            }
        }
        Effort => body["reasoning_effort"] = effort,
        AnthropicAdaptive => {
            body["thinking"] = json!({"type":"adaptive"});
            body["output_config"] = json!({"effort":effort});
        }
        Ollama => {
            body["think"] = if effort == "off" || effort == "on" {
                json!(enabled)
            } else {
                effort
            }
        }
        None => {}
    }
}

pub(crate) const DEFAULT_CONTEXT_WINDOW: u64 = 262_144;
pub(crate) const DEFAULT_MAX_OUTPUT_TOKENS: u64 = 32_768;

/// Conservative, usable definition for a model outside the built-in catalog.
/// The OpenAI-style protocols used by ShellSpan carry text and tools; image
/// input and reasoning remain disabled until an exact definition declares them.
pub(crate) fn declaration_template(provider: &AiProviderConfig) -> Result<ModelDefinition, String> {
    validate_profile(provider)?;
    Ok(ModelDefinition {
        display_name: None,
        context_window: DEFAULT_CONTEXT_WINDOW,
        max_output_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
        request_output_tokens: None,
        tool_calling: Support::Unknown,
        text_input: Support::Supported,
        image_input: Support::Unsupported,
        reasoning: vec![],
        compat: CATALOG.presets[profile_id(provider)?].compat.clone(),
        vision: None,
    })
}
#[cfg(test)]
pub(crate) fn fixture_definition(kind: AiProviderKind, context: u64) -> ModelDefinition {
    let profile = match kind {
        AiProviderKind::OpenAi => "openai",
        AiProviderKind::Ollama => "ollama",
        AiProviderKind::AnthropicMessages => "anthropic",
        _ => "generic",
    };
    let mut compat = CATALOG.presets[profile].compat.clone();
    compat.native_reasoning = true;
    compat.reasoning_encoding = match kind {
        AiProviderKind::OpenAi => ReasoningEncoding::Responses,
        AiProviderKind::Ollama => ReasoningEncoding::Ollama,
        AiProviderKind::AnthropicMessages => ReasoningEncoding::AnthropicAdaptive,
        _ => ReasoningEncoding::Thinking,
    };
    ModelDefinition {
        display_name: None,
        context_window: context,
        max_output_tokens: 4096.min(context / 4),
        request_output_tokens: None,
        tool_calling: Support::Supported,
        text_input: Support::Supported,
        image_input: Support::Unsupported,
        reasoning: vec![ReasoningOption {
            wire_value: None,
            id: "off".into(),
            display_name: "Off".into(),
        }],
        compat,
        vision: None,
    }
}

pub(crate) fn bundled_preset_models(
    id: &str,
    kind: AiProviderKind,
) -> Result<BTreeMap<String, ModelDefinition>, String> {
    let preset = CATALOG.presets.get(id).ok_or("UNKNOWN_PROFILE")?;
    if preset.kind != kind {
        return Err("UNSUPPORTED_OPTION: preset protocol mismatch".into());
    }
    Ok(preset
        .models
        .iter()
        .map(|(id, model)| (id.clone(), model.resolve(&preset.compat)))
        .collect())
}

pub(crate) fn bundled_preset_default_model(id: &str) -> Option<&'static str> {
    CATALOG
        .presets
        .get(id)
        .and_then(|preset| preset.default_model.as_deref())
}

pub(crate) fn preset_models(
    id: &str,
    kind: AiProviderKind,
) -> Result<BTreeMap<String, ModelDefinition>, String> {
    let mut resolved = bundled_preset_models(id, kind)?;
    if let Ok(guard) = RUNTIME_OVERRIDES.read() {
        if let Some(override_preset) = guard.resolved.presets.get(id) {
            for (model_id, definition) in &override_preset.models {
                resolved.insert(model_id.clone(), definition.clone());
            }
        }
    }
    Ok(resolved)
}

pub(crate) fn is_model_overridden_in_catalog(profile: &str, model_id: &str) -> bool {
    RUNTIME_OVERRIDES.read().ok().is_some_and(|guard| {
        guard
            .resolved
            .presets
            .get(profile)
            .is_some_and(|preset| preset.models.contains_key(model_id))
    })
}

#[cfg(test)]
pub(crate) fn bundled_model_definition(profile: &str, model_id: &str) -> Option<ModelDefinition> {
    let preset = CATALOG.presets.get(profile)?;
    preset
        .models
        .get(model_id)
        .map(|model| model.resolve(&preset.compat))
}

fn atomic_write_text(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory {}: {e}", parent.display()))?;
    }
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("models.json");
    let tmp_path = path.with_file_name(format!(".{file_name}.{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&tmp_path, content)
        .map_err(|e| format!("Failed to write {}: {e}", tmp_path.display()))?;
    if let Err(rename_err) = fs::rename(&tmp_path, path) {
        #[cfg(windows)]
        {
            if path.exists() {
                let _ = fs::remove_file(path);
                if fs::rename(&tmp_path, path).is_ok() {
                    return Ok(());
                }
            }
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to replace {}: {rename_err}",
            path.display()
        ));
    }
    Ok(())
}

fn sync_schema_file(schema_path: &Path) -> Result<(), String> {
    if let Ok(existing) = fs::read_to_string(schema_path) {
        if existing == CATALOG_OVERRIDES_SCHEMA_JSON {
            return Ok(());
        }
    }
    atomic_write_text(schema_path, CATALOG_OVERRIDES_SCHEMA_JSON)
}

pub(crate) fn apply_patch_to_existing_definition(
    profile: &str,
    kind: AiProviderKind,
    model_id: &str,
    existing: ModelDefinition,
    patch: &ModelOverridePatch,
) -> Result<ModelDefinition, String> {
    let trimmed_id = model_id.trim();
    if trimmed_id.is_empty() || trimmed_id != model_id || model_id.len() > 256 {
        return Err("UNKNOWN_MODEL: model ID must be nonempty and exact".into());
    }
    let context_window = patch.context_window.unwrap_or(existing.context_window);
    let max_output_tokens = patch
        .max_output_tokens
        .unwrap_or(existing.max_output_tokens);
    if context_window == 0
        || context_window > 9_007_199_254_740_991
        || max_output_tokens == 0
        || max_output_tokens > 9_007_199_254_740_991
    {
        return Err("UNSUPPORTED_OPTION: token counts must be positive exact JSON integers".into());
    }
    if max_output_tokens > context_window {
        return Err("UNSUPPORTED_OPTION: maxOutputTokens cannot exceed contextWindow".into());
    }
    let mut def = existing;
    if let Some(display_name) = &patch.display_name {
        let trimmed = display_name.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return Err("UNSUPPORTED_OPTION: model displayName must be 1..=128 bytes".into());
        }
        def.display_name = Some(trimmed.to_string());
    }
    def.context_window = context_window;
    def.max_output_tokens = max_output_tokens;
    if let Some(request_output_tokens) = patch.request_output_tokens {
        if request_output_tokens == 0 || request_output_tokens > def.max_output_tokens {
            return Err("UNSUPPORTED_OPTION: requestOutputTokens must be positive and no greater than maxOutputTokens".into());
        }
        def.request_output_tokens = Some(request_output_tokens);
    } else if def
        .request_output_tokens
        .is_some_and(|existing_req| existing_req > def.max_output_tokens)
    {
        def.request_output_tokens = Some(def.max_output_tokens);
    }
    if let Some(tool_calling) = patch.tool_calling {
        def.tool_calling = tool_calling;
    }
    if let Some(image_input) = patch.image_input {
        def.image_input = image_input;
    }
    if def.image_input == Support::Supported {
        let max_request_image_bytes = if profile == "minimax" {
            10 * 1024 * 1024
        } else {
            20 * 1024 * 1024
        };
        match def.vision.as_mut() {
            Some(vision) => {
                vision.reserved_tokens_per_image =
                    vision.reserved_tokens_per_image.min(def.context_window);
            }
            None => {
                def.vision = Some(VisionBudget {
                    max_request_images: 20,
                    max_request_image_bytes,
                    reserved_tokens_per_image: 4096.min(def.context_window),
                    image_token_budget_policy: "Application admission estimate of 4096 tokens per image after immutable normalization; not provider-reported usage. Image count and byte limits are ShellSpan safety limits.".into(),
                });
            }
        }
    } else {
        def.vision = None;
    }
    validate_definition(model_id, &def, kind)?;
    model_input_token_budget(def.context_window, def.output_token_budget())?;
    Ok(def)
}

fn resolve_patch_into_definition(
    profile: &str,
    preset: &Preset,
    model_id: &str,
    existing: Option<ModelDefinition>,
    patch: &ModelOverridePatch,
) -> Result<ModelDefinition, String> {
    let trimmed_id = model_id.trim();
    if trimmed_id.is_empty() || trimmed_id != model_id || model_id.len() > 256 {
        return Err("UNKNOWN_MODEL: model ID must be nonempty and exact".into());
    }
    let base = match existing {
        Some(base) => base,
        None => {
            let (Some(context_window), Some(max_output_tokens)) =
                (patch.context_window, patch.max_output_tokens)
            else {
                return Err(format!(
                    "UNSUPPORTED_OPTION: new model '{model_id}' under profile '{profile}' requires both contextWindow and maxOutputTokens"
                ));
            };
            ModelDefinition {
                display_name: None,
                context_window,
                max_output_tokens,
                request_output_tokens: None,
                tool_calling: patch.tool_calling.unwrap_or(Support::Supported),
                text_input: Support::Supported,
                image_input: patch.image_input.unwrap_or(Support::Unsupported),
                reasoning: Vec::new(),
                compat: preset.compat.clone(),
                vision: None,
            }
        }
    };
    apply_patch_to_existing_definition(profile, preset.kind, model_id, base, patch)
}

pub(crate) fn resolve_overrides_file(
    file: &CatalogOverridesFile,
) -> Result<CatalogOverridesDocument, String> {
    if file.schema_version != 1 {
        return Err("UNSUPPORTED_CATALOG_OVERRIDE_VERSION".into());
    }
    let mut resolved = CatalogOverridesDocument::default();
    for (profile, preset_file) in &file.presets {
        let preset = CATALOG
            .presets
            .get(profile)
            .ok_or_else(|| format!("UNKNOWN_PROFILE: {profile}"))?;
        if preset.models.is_empty() {
            return Err(format!(
                "UNSUPPORTED_OPTION: profile '{profile}' does not have a static built-in catalog"
            ));
        }
        if preset_file.models.len() > MAX_OVERRIDE_MODELS {
            return Err(format!(
                "UNSUPPORTED_OPTION: catalog override supports at most {MAX_OVERRIDE_MODELS} models per profile"
            ));
        }
        let mut entry = PresetCatalogOverride::default();
        for (model_id, patch) in &preset_file.models {
            let bundled = preset
                .models
                .get(model_id)
                .map(|m| m.resolve(&preset.compat));
            let def = resolve_patch_into_definition(profile, preset, model_id, bundled, patch)?;
            entry.models.insert(model_id.clone(), def);
        }
        if let Some(default_model) = &preset_file.default_model {
            let trimmed = default_model.trim();
            if trimmed.is_empty() || trimmed != default_model || default_model.len() > 256 {
                return Err("UNKNOWN_MODEL: defaultModel must be nonempty and exact".into());
            }
            if !preset.models.contains_key(default_model)
                && !entry.models.contains_key(default_model)
            {
                return Err(format!(
                    "UNKNOWN_MODEL: defaultModel '{default_model}' does not exist in profile '{profile}'"
                ));
            }
            entry.default_model = Some(default_model.clone());
        }
        if entry.default_model.is_some() || !entry.models.is_empty() {
            resolved.presets.insert(profile.clone(), entry);
        }
    }
    validate_overrides(&resolved)?;
    Ok(resolved)
}

fn overrides_doc_to_sparse_file(doc: &CatalogOverridesDocument) -> CatalogOverridesFile {
    let mut file = CatalogOverridesFile::default();
    for (profile, preset_override) in &doc.presets {
        let Some(preset) = CATALOG.presets.get(profile) else {
            continue;
        };
        let mut preset_file = PresetCatalogOverrideFile {
            default_model: preset_override.default_model.clone(),
            models: BTreeMap::new(),
        };
        for (model_id, def) in &preset_override.models {
            let patch = match preset.models.get(model_id) {
                Some(bundled_raw) => {
                    let bundled = bundled_raw.resolve(&preset.compat);
                    ModelOverridePatch {
                        display_name: (def.display_name != bundled.display_name)
                            .then(|| def.display_name.clone())
                            .flatten(),
                        context_window: (def.context_window != bundled.context_window)
                            .then_some(def.context_window),
                        max_output_tokens: (def.max_output_tokens != bundled.max_output_tokens)
                            .then_some(def.max_output_tokens),
                        request_output_tokens: (def.request_output_tokens
                            != bundled.request_output_tokens)
                            .then_some(def.request_output_tokens)
                            .flatten(),
                        tool_calling: (def.tool_calling != bundled.tool_calling)
                            .then_some(def.tool_calling),
                        image_input: (def.image_input != bundled.image_input)
                            .then_some(def.image_input),
                    }
                }
                None => ModelOverridePatch {
                    display_name: def.display_name.clone(),
                    context_window: Some(def.context_window),
                    max_output_tokens: Some(def.max_output_tokens),
                    request_output_tokens: def.request_output_tokens,
                    tool_calling: Some(def.tool_calling),
                    image_input: Some(def.image_input),
                },
            };
            if !patch.is_empty() || !preset.models.contains_key(model_id) {
                preset_file.models.insert(model_id.clone(), patch);
            }
        }
        if preset_file.default_model.is_some() || !preset_file.models.is_empty() {
            file.presets.insert(profile.clone(), preset_file);
        }
    }
    file
}

fn serialize_overrides_file(file: &CatalogOverridesFile) -> Result<String, String> {
    let mut normalized = file.clone();
    if normalized.schema.is_none() {
        normalized.schema = Some(MODELS_CONFIG_SCHEMA_REF.to_string());
    }
    normalized
        .presets
        .retain(|_, preset| preset.default_model.is_some() || !preset.models.is_empty());
    let mut pretty = serde_json::to_string_pretty(&normalized).map_err(|e| e.to_string())?;
    pretty.push('\n');
    Ok(pretty)
}

pub(crate) fn validate_overrides(doc: &CatalogOverridesDocument) -> Result<(), String> {
    if doc.schema_version != 1 {
        return Err("UNSUPPORTED_CATALOG_OVERRIDE_VERSION".into());
    }
    for (profile, preset_override) in &doc.presets {
        let preset = CATALOG
            .presets
            .get(profile)
            .ok_or_else(|| format!("UNKNOWN_PROFILE: {profile}"))?;
        if preset.models.is_empty() {
            return Err(format!(
                "UNSUPPORTED_OPTION: profile '{profile}' does not have a static built-in catalog"
            ));
        }
        for (model_id, definition) in &preset_override.models {
            validate_definition(model_id, definition, preset.kind)?;
        }
        if let Some(default_model) = &preset_override.default_model {
            if default_model.trim() != default_model || default_model.is_empty() {
                return Err("UNKNOWN_MODEL: defaultModel must be nonempty and exact".into());
            }
            if !preset.models.contains_key(default_model)
                && !preset_override.models.contains_key(default_model)
            {
                return Err(format!(
                    "UNKNOWN_MODEL: defaultModel '{default_model}' does not exist in profile '{profile}'"
                ));
            }
        }
    }
    Ok(())
}

pub(crate) fn is_curated_static_profile(profile: &str) -> bool {
    CATALOG
        .presets
        .get(profile)
        .is_some_and(|preset| !preset.models.is_empty())
}

fn snapshot_from_state(state: &RuntimeOverridesState) -> CatalogDefaultsSnapshot {
    let mut defaults = BTreeMap::new();
    for (profile, preset) in &CATALOG.presets {
        let effective = state
            .resolved
            .presets
            .get(profile)
            .and_then(|o| o.default_model.clone())
            .or_else(|| preset.default_model.clone());
        if let Some(model) = effective {
            defaults.insert(profile.clone(), model);
        }
    }
    let has_overrides = state
        .resolved
        .presets
        .values()
        .any(|o| o.default_model.is_some() || !o.models.is_empty());
    let override_model_count = state
        .resolved
        .presets
        .values()
        .map(|o| o.models.len())
        .sum();
    let config_exists = state.config_path.as_ref().is_some_and(|path| path.exists());
    CatalogDefaultsSnapshot {
        has_overrides,
        override_model_count,
        config_path: state
            .config_path
            .as_ref()
            .map(|path| crate::path_utils::portable_local_path(path)),
        schema_path: state
            .schema_path
            .as_ref()
            .map(|path| crate::path_utils::portable_local_path(path)),
        config_exists,
        load_error: state.load_error.clone(),
        defaults,
        overrides: state.resolved.clone(),
    }
}

pub(crate) fn catalog_defaults_snapshot() -> CatalogDefaultsSnapshot {
    let guard = RUNTIME_OVERRIDES
        .read()
        .map(|g| g.clone())
        .unwrap_or_default();
    snapshot_from_state(&guard)
}

pub(crate) fn hydrate_runtime_overrides(
    layout: Option<&crate::storage_layout::StorageLayout>,
    db: &crate::db::Database,
) {
    let config_path = layout.map(|l| l.models_config_path());
    let schema_path = layout.map(|l| l.models_schema_path());
    if let Some(path) = schema_path.as_deref() {
        if let Err(error) = sync_schema_file(path) {
            log::warn!("Failed to sync LLM models schema file: {error}");
        }
    }

    let mut next_state = RuntimeOverridesState {
        resolved: CatalogOverridesDocument::default(),
        file: CatalogOverridesFile::default(),
        config_path: config_path.clone(),
        schema_path,
        load_error: None,
    };

    if let Some(path) = config_path.as_deref().filter(|p| p.exists()) {
        match fs::read_to_string(path)
            .map_err(|e| format!("Failed to read {}: {e}", path.display()))
            .and_then(|raw| parse_and_resolve_overrides_file(&raw))
        {
            Ok((file, resolved)) => {
                next_state.file = file;
                next_state.resolved = resolved;
            }
            Err(error) => {
                log::warn!(
                    "Ignoring invalid LLM models config {}: {error}",
                    path.display()
                );
                next_state.load_error = Some(error);
            }
        }
    } else if let Ok(preferences) = db.load_preferences() {
        if let Some((_, raw)) = preferences.iter().find(|(k, _)| k == CATALOG_OVERRIDES_KEY) {
            match serde_json::from_str::<CatalogOverridesDocument>(raw)
                .map_err(|e| format!("INVALID_CATALOG_OVERRIDE_DOCUMENT: {e}"))
                .and_then(|doc| validate_overrides(&doc).map(|()| doc))
            {
                Ok(doc) => {
                    let sparse = overrides_doc_to_sparse_file(&doc);
                    if let Some(path) = config_path.as_deref() {
                        match serialize_overrides_file(&sparse)
                            .and_then(|content| atomic_write_text(path, &content))
                        {
                            Ok(()) => {
                                let _ = db.delete_preferences(&[CATALOG_OVERRIDES_KEY.into()]);
                            }
                            Err(error) => {
                                log::warn!(
                                    "Failed to migrate legacy catalog overrides to {}: {error}",
                                    path.display()
                                );
                            }
                        }
                    }
                    next_state.file = sparse;
                    next_state.resolved = doc;
                }
                Err(error) => {
                    log::warn!("Ignoring invalid persisted LLM catalog overrides: {error}");
                }
            }
        }
    }

    if let Ok(mut guard) = RUNTIME_OVERRIDES.write() {
        *guard = next_state;
    }
}

fn parse_and_resolve_overrides_file(
    raw: &str,
) -> Result<(CatalogOverridesFile, CatalogOverridesDocument), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        let file = CatalogOverridesFile::default();
        return Ok((file, CatalogOverridesDocument::default()));
    }
    let file: CatalogOverridesFile =
        serde_json::from_str(trimmed).map_err(|e| format!("INVALID_MODELS_CONFIG_JSON: {e}"))?;
    let resolved = resolve_overrides_file(&file)?;
    Ok((file, resolved))
}

pub(crate) fn preview_reload_from_disk(
) -> Result<Option<(CatalogOverridesFile, CatalogOverridesDocument)>, String> {
    let (config_path, schema_path) = {
        let guard = RUNTIME_OVERRIDES
            .read()
            .map_err(|_| "CATALOG_OVERRIDES_UNAVAILABLE".to_string())?;
        (guard.config_path.clone(), guard.schema_path.clone())
    };
    if let Some(path) = schema_path.as_deref() {
        let _ = sync_schema_file(path);
    }
    let Some(path) = config_path else {
        return Ok(None);
    };
    if !path.exists() {
        return Ok(Some((
            CatalogOverridesFile::default(),
            CatalogOverridesDocument::default(),
        )));
    }
    let raw =
        fs::read_to_string(&path).map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    parse_and_resolve_overrides_file(&raw).map(Some)
}

pub(crate) fn commit_reloaded_runtime_overrides(
    file: CatalogOverridesFile,
    resolved: CatalogOverridesDocument,
) -> Result<CatalogDefaultsSnapshot, String> {
    let mut guard = RUNTIME_OVERRIDES
        .write()
        .map_err(|_| "CATALOG_OVERRIDES_UNAVAILABLE".to_string())?;
    guard.file = file;
    guard.resolved = resolved;
    guard.load_error = None;
    Ok(snapshot_from_state(&guard))
}

pub(crate) fn record_reload_error(error: String) -> Result<CatalogDefaultsSnapshot, String> {
    let mut guard = RUNTIME_OVERRIDES
        .write()
        .map_err(|_| "CATALOG_OVERRIDES_UNAVAILABLE".to_string())?;
    guard.load_error = Some(error);
    Ok(snapshot_from_state(&guard))
}

pub(crate) fn open_models_config_file() -> Result<CatalogDefaultsSnapshot, String> {
    let (config_path, schema_path, current_file) = {
        let guard = RUNTIME_OVERRIDES
            .read()
            .map_err(|_| "CATALOG_OVERRIDES_UNAVAILABLE".to_string())?;
        (
            guard.config_path.clone(),
            guard.schema_path.clone(),
            guard.file.clone(),
        )
    };
    let config_path = config_path.ok_or_else(|| {
        "MODELS_CONFIG_UNAVAILABLE: models config path is not initialized".to_string()
    })?;
    if let Some(path) = schema_path.as_deref() {
        sync_schema_file(path)?;
    }
    if !config_path.exists() {
        let content = serialize_overrides_file(&current_file)?;
        atomic_write_text(&config_path, &content)?;
    }
    crate::commands::open_path(crate::path_utils::portable_local_path(&config_path))?;
    Ok(catalog_defaults_snapshot())
}

pub(crate) fn reset_runtime_overrides(
    db: &crate::db::Database,
) -> Result<CatalogDefaultsSnapshot, String> {
    let mut guard = RUNTIME_OVERRIDES
        .write()
        .map_err(|_| "CATALOG_OVERRIDES_UNAVAILABLE".to_string())?;
    let empty_file = CatalogOverridesFile::default();
    if let Some(path) = guard.schema_path.as_deref() {
        let _ = sync_schema_file(path);
    }
    if let Some(path) = guard.config_path.as_deref() {
        if path.exists() {
            let content = serialize_overrides_file(&empty_file)?;
            atomic_write_text(path, &content)?;
        }
    }
    let _ = db.delete_preferences(&[CATALOG_OVERRIDES_KEY.into()]);
    guard.file = empty_file;
    guard.resolved = CatalogOverridesDocument::default();
    guard.load_error = None;
    Ok(snapshot_from_state(&guard))
}

const MAX_OVERRIDE_MODELS: usize = 32;

pub(crate) fn apply_override_input_to_file(
    base: &CatalogOverridesFile,
    input: CatalogOverrideApplyInput,
) -> Result<(CatalogOverridesFile, CatalogOverridesDocument), String> {
    let preset = CATALOG
        .presets
        .get(&input.profile)
        .ok_or_else(|| format!("UNKNOWN_PROFILE: {}", input.profile))?;
    if preset.models.is_empty() {
        return Err(format!(
            "UNSUPPORTED_OPTION: profile '{}' does not have a static built-in catalog",
            input.profile
        ));
    }
    if input.models.len() > MAX_OVERRIDE_MODELS {
        return Err(format!(
            "UNSUPPORTED_OPTION: catalog override supports at most {MAX_OVERRIDE_MODELS} models"
        ));
    }
    let mut next_file = base.clone();
    if next_file.schema.is_none() {
        next_file.schema = Some(MODELS_CONFIG_SCHEMA_REF.to_string());
    }
    next_file.schema_version = 1;
    let entry = next_file.presets.entry(input.profile.clone()).or_default();
    for model in input.models {
        let model_id = model.id.trim().to_string();
        if model_id.is_empty() || model_id != model.id || model_id.len() > 256 {
            return Err("UNKNOWN_MODEL: model ID must be nonempty and exact".into());
        }
        let patch = entry.models.entry(model_id.clone()).or_default();
        if let Some(display_name) = model.display_name {
            let trimmed = display_name.trim().to_string();
            if trimmed.is_empty() || trimmed.len() > 128 {
                return Err("UNSUPPORTED_OPTION: model displayName must be 1..=128 bytes".into());
            }
            patch.display_name = Some(trimmed);
        }
        if let Some(context_window) = model.context_window {
            patch.context_window = Some(context_window);
        }
        if let Some(max_output_tokens) = model.max_output_tokens {
            patch.max_output_tokens = Some(max_output_tokens);
        }
        if let Some(request_output_tokens) = model.request_output_tokens {
            patch.request_output_tokens = Some(request_output_tokens);
        }
        if let Some(tool_calling) = model.tool_calling {
            patch.tool_calling = Some(tool_calling);
        }
        if let Some(image_input) = model.image_input {
            patch.image_input = Some(image_input);
        }
    }
    if let Some(default_model) = input.default_model {
        let trimmed = default_model.trim().to_string();
        if trimmed.is_empty() || trimmed != default_model || trimmed.len() > 256 {
            return Err("UNKNOWN_MODEL: defaultModel must be nonempty and exact".into());
        }
        entry.default_model = Some(trimmed);
    }
    next_file
        .presets
        .retain(|_, o| o.default_model.is_some() || !o.models.is_empty());
    let resolved = resolve_overrides_file(&next_file)?;
    Ok((next_file, resolved))
}

#[cfg(test)]
pub(crate) fn apply_override_input_to_doc(
    base: &CatalogOverridesDocument,
    input: CatalogOverrideApplyInput,
) -> Result<CatalogOverridesDocument, String> {
    let base_file = overrides_doc_to_sparse_file(base);
    let (_, resolved) = apply_override_input_to_file(&base_file, input)?;
    Ok(resolved)
}

pub(crate) fn apply_runtime_override_input(
    db: &crate::db::Database,
    input: CatalogOverrideApplyInput,
) -> Result<CatalogDefaultsSnapshot, String> {
    let mut guard = RUNTIME_OVERRIDES
        .write()
        .map_err(|_| "CATALOG_OVERRIDES_UNAVAILABLE".to_string())?;
    let (next_file, next_resolved) = apply_override_input_to_file(&guard.file, input)?;
    if let Some(path) = guard.schema_path.as_deref() {
        sync_schema_file(path)?;
    }
    if let Some(path) = guard.config_path.as_deref() {
        let content = serialize_overrides_file(&next_file)?;
        atomic_write_text(path, &content)?;
        let _ = db.delete_preferences(&[CATALOG_OVERRIDES_KEY.into()]);
    } else {
        let raw = serde_json::to_string(&next_resolved).map_err(|e| e.to_string())?;
        db.save_preferences(&[(CATALOG_OVERRIDES_KEY.into(), raw)])?;
    }
    guard.file = next_file;
    guard.resolved = next_resolved;
    guard.load_error = None;
    Ok(snapshot_from_state(&guard))
}
