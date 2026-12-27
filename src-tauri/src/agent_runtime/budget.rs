use serde::{Deserialize, Serialize};

use crate::ai::AiProviderConfig;

use super::{ModelMessage, ModelRequest};

const COMPACTION_THRESHOLD_PERCENT: u64 = 85;
const COMPACTION_TARGET_PERCENT: u64 = 60;
pub(crate) const COMPACT_CONTEXT_WINDOW_MAX_TOKENS: u64 = 32_768;

pub(crate) fn uses_compact_prompt_profile(context_window: u64) -> bool {
    context_window <= COMPACT_CONTEXT_WINDOW_MAX_TOKENS
}

/// Size-only evidence tying an estimate to a request's routed model configuration.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InputTokenMeasurement {
    pub(crate) identity: String,
    pub(crate) heuristic_tokens: u64,
    pub(crate) usage_adjustment_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) anchor_request_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelSurfaceBudget {
    pub(crate) reserved_tokens_per_image: u64,
    pub(crate) context_window: u64,
    pub(crate) output_reserve_tokens: u64,
    pub(crate) safety_reserve_tokens: u64,
    pub(crate) usable_input_tokens: u64,
    pub(crate) compaction_threshold_tokens: u64,
    pub(crate) compaction_target_tokens: u64,
    pub(crate) system_tokens: u64,
    pub(crate) tool_schema_tokens: u64,
    pub(crate) message_tokens: u64,
    pub(crate) estimated_input_tokens: u64,
    pub(crate) estimated_input_bytes: u64,
    pub(crate) maximum_input_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) input_measurement: Option<InputTokenMeasurement>,
    #[serde(skip)]
    pub(crate) tool_message_sizes: std::collections::BTreeMap<String, Vec<(u64, u64)>>,
    #[serde(skip)]
    pub(crate) assistant_message_sizes: Vec<(u64, u64)>,
}

impl ModelSurfaceBudget {
    pub(crate) fn fits_hard_limit(&self) -> bool {
        self.estimated_input_tokens <= self.usable_input_tokens
            && self.estimated_input_bytes <= self.maximum_input_bytes
    }

    pub(crate) fn diagnostic(&self) -> String {
        format!(
            "system={} tokens; tools={} tokens; messages={} tokens; total={} tokens/{} bytes; input limit={} tokens/{} bytes; output reserve={}; safety reserve={}; compaction target={}",
            self.system_tokens, self.tool_schema_tokens, self.message_tokens,
            self.estimated_input_tokens, self.estimated_input_bytes,
            self.usable_input_tokens, self.maximum_input_bytes,
            self.output_reserve_tokens, self.safety_reserve_tokens,
            self.compaction_target_tokens,
        )
    }

    pub(crate) fn requires_compaction(&self) -> bool {
        self.estimated_input_tokens >= self.compaction_threshold_tokens
            || self.estimated_input_bytes >= self.maximum_input_bytes
    }
}

/// Counts only categories and sizes. Never persist request bodies in budget diagnostics.
pub(crate) fn request_budget_breakdown(
    request: &ModelRequest,
    budget: &ModelSurfaceBudget,
) -> serde_json::Value {
    let mut categories = std::collections::BTreeMap::<&str, (u64, u64, u64)>::new();
    let mut tool_results = Vec::new();
    for message in &request.messages {
        let (tokens, bytes) = model_message_measurement(message, budget.reserved_tokens_per_image);
        let category = match message {
            ModelMessage::User { .. } | ModelMessage::UserImages { .. } => "userAndRuntimeContext",
            ModelMessage::Assistant { .. } => "assistantAndToolCalls",
            ModelMessage::Tool { name, .. } => {
                tool_results
                    .push(serde_json::json!({"name": name, "tokens": tokens, "bytes": bytes}));
                "toolResults"
            }
        };
        let entry = categories.entry(category).or_default();
        entry.0 += 1;
        entry.1 += tokens;
        entry.2 += bytes;
    }
    serde_json::json!({"budget": budget, "messageCategories": categories, "toolResults": tool_results})
}

pub(crate) fn estimate_model_surface_budget(
    provider: &AiProviderConfig,
    request: &ModelRequest,
) -> Result<ModelSurfaceBudget, String> {
    let model = crate::llm::catalog::resolve(provider)?;
    let context_window = model.context_window;
    let output_reserve_tokens = model.output_token_budget();
    let image_reserve = model
        .vision
        .as_ref()
        .map_or(0, |v| v.reserved_tokens_per_image);
    let (safety_reserve_tokens, usable_input_tokens) =
        crate::llm::catalog::model_input_token_budget(context_window, output_reserve_tokens)?;
    let compaction_threshold_tokens =
        usable_input_tokens.saturating_mul(COMPACTION_THRESHOLD_PERCENT) / 100;
    let compaction_target_tokens =
        usable_input_tokens.saturating_mul(COMPACTION_TARGET_PERCENT) / 100;
    let system_bytes = request.system_prompt.len() as u64;
    let tool_schema_bytes = serde_json::to_vec(&request.tools)
        .map(|value| value.len() as u64)
        .unwrap_or(u64::MAX / 8);
    let system_tokens = estimate_tokens(system_bytes);
    let tool_schema_tokens = estimate_tokens(tool_schema_bytes);
    if system_tokens.saturating_add(tool_schema_tokens) >= usable_input_tokens {
        return Err(format!("INVALID_MODEL_TOKEN_BUDGET: input budget {usable_input_tokens} cannot hold fixed system and tool instructions ({} tokens); reduce the request output budget or increase the context window", system_tokens.saturating_add(tool_schema_tokens)));
    }
    let mut message_bytes = 0u64;
    let mut message_tokens = 0u64;
    let mut tool_message_sizes = std::collections::BTreeMap::<String, Vec<(u64, u64)>>::new();
    let mut assistant_message_sizes = Vec::new();
    for message in &request.messages {
        let (tokens, bytes) = model_message_measurement(message, image_reserve);
        message_bytes = message_bytes.saturating_add(bytes);
        message_tokens = message_tokens.saturating_add(tokens);
        match message {
            ModelMessage::Tool { call_id, .. } => {
                tool_message_sizes
                    .entry(call_id.clone())
                    .or_default()
                    .push((tokens, bytes));
            }
            ModelMessage::Assistant { .. } => {
                assistant_message_sizes.push((tokens, bytes));
            }
            _ => {}
        }
    }
    let estimated_input_tokens = system_tokens
        .saturating_add(tool_schema_tokens)
        .saturating_add(message_tokens);
    let estimated_input_bytes = system_bytes
        .saturating_add(tool_schema_bytes)
        .saturating_add(message_bytes);

    Ok(ModelSurfaceBudget {
        reserved_tokens_per_image: image_reserve,
        context_window,
        output_reserve_tokens,
        safety_reserve_tokens,
        usable_input_tokens,
        compaction_threshold_tokens,
        compaction_target_tokens,
        system_tokens,
        tool_schema_tokens,
        message_tokens,
        estimated_input_tokens,
        estimated_input_bytes,
        maximum_input_bytes: usable_input_tokens.saturating_mul(4),
        input_measurement: None,
        tool_message_sizes,
        assistant_message_sizes,
    })
}

fn model_message_bytes(message: &ModelMessage) -> u64 {
    let normalized = serde_json::to_vec(message)
        .map(|value| value.len() as u64)
        .unwrap_or(u64::MAX / 16);
    // Prepared provider replay is skipped by ModelMessage's audit serialization,
    // but still travels on the wire. Include it in admission accounting.
    if let ModelMessage::Assistant {
        native_replay: Some(replay),
        ..
    } = message
    {
        normalized.saturating_add(
            serde_json::to_vec(replay).map_or(u64::MAX / 16, |value| value.len() as u64),
        )
    } else {
        normalized
    }
}

fn model_message_measurement(message: &ModelMessage, reserved_tokens_per_image: u64) -> (u64, u64) {
    let bytes = model_message_bytes(message);
    let image_reserve = match message {
        // Admission estimate from the selected model; never provider-reported usage.
        ModelMessage::UserImages { images, .. } => images.len() as u64 * reserved_tokens_per_image,
        _ => 0,
    };
    // Four bytes per token is deliberately conservative for mixed prose,
    // paths, JSON arguments and tool output. The per-message framing reserve
    // covers provider role/name/call identifiers that are not literal text.
    let tokens = estimate_tokens(bytes)
        .saturating_add(8)
        .saturating_add(image_reserve);
    (tokens, bytes)
}

pub(crate) fn measure_model_messages(
    messages: &[ModelMessage],
    reserved_tokens_per_image: u64,
) -> (u64, u64) {
    messages.iter().fold((0, 0), |(tokens, bytes), message| {
        let (message_tokens, message_bytes) =
            model_message_measurement(message, reserved_tokens_per_image);
        (
            tokens.saturating_add(message_tokens),
            bytes.saturating_add(message_bytes),
        )
    })
}

fn estimate_tokens(bytes: u64) -> u64 {
    bytes.saturating_add(3) / 4
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::ai::AiProviderKind;

    use super::*;
    use crate::agent_runtime::{ModelContentBlock, ModelToolCall, ModelToolDefinition};

    #[test]
    fn prepared_private_metadata_is_counted_without_entering_diagnostics() {
        let source = include_str!("../../../AGENTS.md");
        let message = ModelMessage::Assistant {
            content: vec![ModelContentBlock::Text {
                text: source.into(),
            }],
            replay: None,
            native_replay: Some(json!({"reasoningDetails":source})),
        };
        let normalized = serde_json::to_vec(&message).unwrap().len() as u64;
        assert!(model_message_bytes(&message) > normalized + source.len() as u64);
        let request = ModelRequest {
            request_id: "budget".into(),
            surface_generation: 0,
            system_prompt: String::new(),
            messages: vec![message],
            tools: vec![],
            tool_choice: Default::default(),
            prompt_cache_key: None,
            ephemeral_tail_messages: 0,
        };
        let budget = estimate_model_surface_budget(&provider(16384), &request).unwrap();
        let diagnostic = request_budget_breakdown(&request, &budget).to_string();
        assert!(!diagnostic.contains(source.lines().next().unwrap()));
        assert!(!diagnostic.contains("reasoningDetails"));
    }

    fn provider(context: u64) -> AiProviderConfig {
        AiProviderConfig {
            model_definition: Some(crate::llm::catalog::fixture_definition(
                AiProviderKind::OpenAiCompatible,
                context,
            )),
            profile: "generic".into(),
            retry_policy: None,
            id: "fixture".into(),
            kind: AiProviderKind::OpenAiCompatible,
            base_url: "http://127.0.0.1".into(),
            model: "synthetic-budget".into(),
            reasoning_effort: Some("off".to_string()),
            requires_api_key: false,
            api_key: None,
        }
    }

    #[test]
    fn budget_counts_system_tools_messages_and_provider_model_window() {
        let request = ModelRequest {
            request_id: "request".into(),
            surface_generation: 0,
            system_prompt: "system prompt".into(),
            messages: vec![
                ModelMessage::User {
                    content: "x".repeat(8_000),
                },
                ModelMessage::Assistant {
                    content: vec![
                        ModelContentBlock::Text {
                            text: "inspect".into(),
                        },
                        ModelContentBlock::ToolCall {
                            call: ModelToolCall {
                                call_id: "call".into(),
                                provider_call_id: None,
                                name: "read_file".into(),
                                arguments: json!({"path": "/tmp/example"}),
                            },
                        },
                    ],
                    replay: None,
                    native_replay: None,
                },
            ],
            tools: vec![ModelToolDefinition {
                name: "read_file".into(),
                description: "read".into(),
                input_schema: json!({"type": "object"}),
            }],
            tool_choice: Default::default(),
            prompt_cache_key: None,
            ephemeral_tail_messages: 0,
        };
        let budget = estimate_model_surface_budget(&provider(16384), &request).unwrap();
        assert_eq!(budget.context_window, 16_384);
        assert!(budget.system_tokens > 0);
        assert!(budget.tool_schema_tokens > 0);
        assert!(budget.message_tokens > 2_000);
        assert_eq!(
            budget.estimated_input_tokens,
            budget.system_tokens + budget.tool_schema_tokens + budget.message_tokens
        );
    }

    #[test]
    fn fixed_instructions_that_cannot_fit_fail_before_compaction() {
        let source = include_str!("driver.rs");
        let mut request = ModelRequest {
            request_id: "fixed-input-capacity".into(),
            surface_generation: 0,
            system_prompt: source.into(),
            messages: vec![],
            tools: vec![],
            tool_choice: Default::default(),
            prompt_cache_key: None,
            ephemeral_tail_messages: 0,
        };
        assert!(estimate_model_surface_budget(&provider(8192), &request)
            .unwrap_err()
            .starts_with("INVALID_MODEL_TOKEN_BUDGET:"));
        request.system_prompt.clear();
        request.messages.push(ModelMessage::User {
            content: source.into(),
        });
        let budget = estimate_model_surface_budget(&provider(8192), &request).unwrap();
        assert!(budget.requires_compaction());
        assert!(!budget.fits_hard_limit());
    }

    #[test]
    fn threshold_is_strictly_below_usable_window_and_has_a_lower_target() {
        let request = ModelRequest {
            request_id: "request".into(),
            surface_generation: 0,
            system_prompt: "system prompt".into(),
            messages: vec![ModelMessage::User {
                content: "x".repeat(64 * 1024),
            }],
            tools: Vec::new(),
            tool_choice: Default::default(),
            prompt_cache_key: None,
            ephemeral_tail_messages: 0,
        };
        let budget = estimate_model_surface_budget(&provider(8192), &request).unwrap();
        assert!(budget.compaction_target_tokens < budget.compaction_threshold_tokens);
        assert!(budget.compaction_threshold_tokens < budget.context_window);
        assert!(budget.requires_compaction());
    }

    fn format_budget_hotspots(request: &ModelRequest) -> String {
        let mut tool_sizes: Vec<(String, u64)> = request
            .tools
            .iter()
            .map(|tool| {
                let bytes = serde_json::to_vec(tool)
                    .map(|value| value.len() as u64)
                    .unwrap_or(0);
                (tool.name.clone(), estimate_tokens(bytes))
            })
            .collect();
        tool_sizes.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let top_tools = tool_sizes
            .into_iter()
            .take(10)
            .map(|(name, tokens)| format!("{name}={tokens}"))
            .collect::<Vec<_>>()
            .join(", ");

        let mut section_sizes: Vec<(String, u64)> = request
            .system_prompt
            .split("\n\n## ")
            .map(|section| {
                let title = section
                    .lines()
                    .next()
                    .unwrap_or("section")
                    .trim_start_matches("## ")
                    .to_string();
                (title, estimate_tokens(section.len() as u64))
            })
            .collect();
        section_sizes.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let top_sections = section_sizes
            .into_iter()
            .take(5)
            .map(|(title, tokens)| format!("{title}={tokens}"))
            .collect::<Vec<_>>()
            .join(", ");

        format!("topTools=[{top_tools}]; topSections=[{top_sections}]")
    }

    fn sample_header(
        kind: &str,
        target_id: &str,
        profile_id: Option<&str>,
        cwd: Option<&str>,
        surface: crate::agent_runtime::AgentExecutionSurface,
    ) -> crate::agent_runtime::AgentSessionHeader {
        crate::agent_runtime::AgentSessionHeader {
            model_selection: None,
            session_id: format!("budget-{target_id}"),
            task_id: format!("task-{target_id}"),
            goal: "Budget audit".into(),
            title: None,
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(crate::agent_runtime::AgentSessionTarget {
                kind: kind.into(),
                target_id: target_id.into(),
                session_id: "terminal".into(),
                label: None,
                profile_id: profile_id.map(str::to_string),
                host: (kind == "remote").then(|| "example.test".into()),
                port: (kind == "remote").then_some(22),
                username: (kind == "remote").then(|| "ops".into()),
                cwd: cwd.map(str::to_string),
                root_path: None,
                local_root: None,
                source_root: None,
                remote_sandbox_required: None,
                local_sandbox_required: None,
            }),
            permission_mode: Some(
                crate::agent_runtime::AgentSessionPermissionMode::ScopedAutopilot,
            ),
            execution_surface: surface,
            success_criteria: vec![],
            capability_scope: None,
            subagent: None,
            created_at_unix_ms: 0,
        }
    }

    #[test]
    fn fixed_prompt_and_tool_budget_stays_within_target_ceilings() {
        let cases = [
            (
                "local-direct-standard",
                sample_header(
                    "local",
                    "local-target",
                    None,
                    Some("/workspace"),
                    crate::agent_runtime::AgentExecutionSurface::Direct,
                ),
                65_536u64,
                false,
                13_800u64,
            ),
            (
                "local-direct-compact",
                sample_header(
                    "local",
                    "local-compact",
                    None,
                    Some("/workspace"),
                    crate::agent_runtime::AgentExecutionSurface::Direct,
                ),
                32_768u64,
                true,
                11_600u64,
            ),
            (
                "remote-direct-standard",
                sample_header(
                    "remote",
                    "remote-target",
                    Some("profile-1"),
                    Some("/srv/app"),
                    crate::agent_runtime::AgentExecutionSurface::Direct,
                ),
                65_536u64,
                false,
                13_800u64,
            ),
            (
                "workbench-ask",
                sample_header(
                    "workbench",
                    "workbench-ai",
                    None,
                    None,
                    crate::agent_runtime::AgentExecutionSurface::Direct,
                ),
                32_768u64,
                true,
                6_500u64,
            ),
        ];

        for (label, header, context_window, compact, max_fixed_tokens) in cases {
            let candidate_tools = if label == "workbench-ask" {
                crate::agent_runtime::default_model_tools()
                    .into_iter()
                    .filter(|tool| {
                        crate::agent_runtime::user_questions::is_question_tool(&tool.name)
                            || crate::agent_runtime::app_actions::is_app_control_tool(&tool.name)
                            || matches!(
                                tool.name.as_str(),
                                crate::agent_runtime::tool_output::READ_TOOL_RESULT | "update_plan"
                            )
                    })
                    .collect()
            } else {
                crate::agent_runtime::default_model_tools()
            };
            let mut assembly = crate::agent_runtime::assemble_model_input(&header, candidate_tools);
            if label == "workbench-ask" {
                assert!(assembly
                    .system_prompt
                    .contains("ShellSpan Ask Assistant in the Workbench"));
            }
            crate::agent_runtime::prompt::prune_idle_orchestration_tools(
                &header,
                &mut assembly,
                false,
                false,
            );
            if compact {
                assembly.tools.retain(|tool| tool.name != "call_mcp_tool");
                crate::agent_runtime::prompt::apply_compact_context_profile(
                    &header,
                    &mut assembly,
                    false,
                    false,
                );
                crate::agent_runtime::prompt::refresh_tool_dependent_context(
                    &header,
                    &mut assembly,
                );
            }
            let request = ModelRequest {
                request_id: label.into(),
                surface_generation: 0,
                system_prompt: assembly.system_prompt,
                messages: vec![],
                tools: assembly.tools,
                tool_choice: Default::default(),
                prompt_cache_key: None,
                ephemeral_tail_messages: 0,
            };
            let budget = estimate_model_surface_budget(&provider(context_window), &request)
                .unwrap_or_else(|error| panic!("{label}: {error}"));
            let fixed = budget
                .system_tokens
                .saturating_add(budget.tool_schema_tokens);
            assert!(
                fixed <= max_fixed_tokens,
                "{label} fixed budget {fixed} tokens (system={}, tools={}) exceeded ceiling {max_fixed_tokens}; {}",
                budget.system_tokens,
                budget.tool_schema_tokens,
                format_budget_hotspots(&request),
            );
            if compact {
                assert!(
                    fixed < budget.compaction_target_tokens,
                    "{label} fixed budget {fixed} must stay below compaction target {}",
                    budget.compaction_target_tokens,
                );
            }
        }
    }
}
