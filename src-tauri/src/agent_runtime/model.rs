//! Agent history projection and image-store ownership.
pub(crate) use super::model_tools::{default_model_tools, model_tools_with_terminal_interaction};
use super::{
    AgentAssistantContentBlock, AgentRequestToolSchema, AgentSurfaceMessage, AgentSurfaceSnapshot,
    RecordedToolCall,
};
use crate::ai::AiProviderConfig;
#[cfg(test)]
pub(crate) use crate::llm::adapter::ModelAdapterFactory;
use crate::llm::adapter::RequestImageResolver;
#[cfg(test)]
use crate::llm::{adapter::ImageResolvingAdapter, registry::HttpModelAdapterFactory};
pub(crate) use crate::llm::{
    adapter::{ModelAdapter, ModelStreamSink},
    errors::*,
    types::*,
};
use std::sync::Arc;
impl ModelRequest {
    pub(crate) fn from_surface(
        request_id: String,
        surface: &AgentSurfaceSnapshot,
        mut system_prompt: String,
        tools: Vec<AgentRequestToolSchema>,
    ) -> Self {
        let has_ephemeral_input_tool = tools.iter().any(|tool| {
            matches!(
                tool.name.as_str(),
                "write_terminal_input" | "wait_terminal" | "write_process_input" | "exec_command"
            ) || (tool.name == "run_terminal_command"
                && tool.input_schema.pointer("/properties/command").is_some())
        });
        let mut has_historical_receipt = false;
        let mut messages = Vec::with_capacity(surface.messages.len());
        let latest_task_context = surface.messages.iter().rposition(|message| {
            matches!(
                message, AgentSurfaceMessage::User { source, .. }
                    if source.producer_id == "shellspan.agent-instructions.v1"
            )
        });
        for (index, message) in surface.messages.iter().enumerate() {
            // Preserve append-only `Current task request` injections in place so
            // multi-turn conversations and steering keep a stable prompt-cache
            // prefix; only strip superseded legacy `ShellSpan Session instructions.`
            // receipts from older logs.
            if Some(index) != latest_task_context
                && matches!(
                    message, AgentSurfaceMessage::User { source, content, .. }
                        if source.producer_id == "shellspan.agent-instructions.v1"
                            && content.starts_with("ShellSpan Session instructions.")
                )
            {
                continue;
            }
            match message {
                AgentSurfaceMessage::UserImages {
                    content, images, ..
                } => {
                    messages.push(ModelMessage::UserImages {
                        content: crate::ai_attachment::model_content(content),
                        images: images.clone(),
                        data_urls: Vec::new(),
                    });
                }
                AgentSurfaceMessage::User { content, .. } => {
                    messages.push(ModelMessage::User {
                        content: crate::ai_attachment::model_content(content),
                    });
                }
                AgentSurfaceMessage::Assistant {
                    content, replay, ..
                } => {
                    let content = content
                        .iter()
                        .map(|block| match block {
                            AgentAssistantContentBlock::Text { text } => {
                                ModelContentBlock::Text { text: text.clone() }
                            }
                            AgentAssistantContentBlock::Reasoning { text, .. } => {
                                ModelContentBlock::Reasoning {
                                    text: text.clone(),
                                    provider_item: None,
                                }
                            }
                            AgentAssistantContentBlock::ToolCall { call } => {
                                let arguments = model_history_tool_arguments(call);
                                if arguments.get("historicalInput").is_some() {
                                    has_historical_receipt = true;
                                }
                                ModelContentBlock::ToolCall {
                                    call: ModelToolCall {
                                        call_id: call.call_id.clone(),
                                        provider_call_id: None,
                                        name: call.name.clone(),
                                        arguments,
                                    },
                                }
                            }
                        })
                        .collect();
                    messages.push(ModelMessage::Assistant {
                        content,
                        replay: replay
                            .as_deref()
                            .and_then(super::AgentStoredReplay::inline_envelope)
                            .cloned()
                            .map(Box::new),
                        native_replay: None,
                    });
                }
                AgentSurfaceMessage::Tool {
                    call_id,
                    name,
                    content,
                    ..
                } => messages.push(ModelMessage::Tool {
                    call_id: call_id.clone(),
                    provider_call_id: None,
                    name: name.clone(),
                    content: content.clone(),
                }),
            }
        }
        if has_ephemeral_input_tool || has_historical_receipt {
            let prefix = if system_prompt.is_empty() || system_prompt.ends_with("\n\n") {
                "## Historical tool inputs\n"
            } else if system_prompt.ends_with('\n') {
                "\n## Historical tool inputs\n"
            } else {
                "\n\n## Historical tool inputs\n"
            };
            system_prompt.push_str(prefix);
            system_prompt.push_str("Historical tool arguments with historicalInput are non-executable privacy receipts: the original input was not saved. Only historical content was omitted; new tool input is passed unchanged. Never copy these receipts or legacy omission markers into tool calls. An ephemeralInputUnavailable rejection happens before execution, not in the shell. Read current terminal/process state and reconstruct the intended command from the task; if the original input is required and unavailable, report that limitation instead of guessing. Do not repeat rejected input; a second rejection in the same turn pauses the task for user input.");
        }
        Self {
            request_id,
            surface_generation: surface.generation,
            system_prompt,
            messages,
            tools,
            tool_choice: ModelToolChoice::Auto,
            prompt_cache_key: None,
            ephemeral_tail_messages: 0,
        }
    }
}

#[derive(Clone)]
#[cfg_attr(not(test), derive(Default))]
pub(crate) struct ModelRegistry {
    #[cfg(test)]
    factory: Arc<dyn ModelAdapterFactory>,
    runtime: Arc<std::sync::Mutex<Option<crate::llm::runtime::LlmRuntime>>>,
    #[cfg(test)]
    test_configs:
        Arc<std::sync::Mutex<std::collections::HashMap<(String, String), AiProviderConfig>>>,
    pub(crate) images: super::images::ImageStore,
}

#[cfg(test)]
impl Default for ModelRegistry {
    fn default() -> Self {
        Self {
            #[cfg(test)]
            factory: Arc::new(HttpModelAdapterFactory),
            images: Default::default(),
            runtime: Default::default(),
            #[cfg(test)]
            test_configs: Default::default(),
        }
    }
}

impl ModelRegistry {
    #[cfg(test)]
    pub(crate) fn uses_route_store(&self) -> bool {
        self.runtime.lock().is_ok_and(|runtime| runtime.is_some())
    }
    pub(crate) fn configure_llm(
        &self,
        runtime: crate::llm::runtime::LlmRuntime,
    ) -> Result<(), String> {
        *self.runtime.lock().map_err(|_| "LLM_RUNTIME_UNAVAILABLE")? = Some(runtime);
        Ok(())
    }
    pub(crate) fn usage_database(&self) -> Option<crate::db::Database> {
        self.runtime
            .lock()
            .ok()
            .and_then(|runtime| runtime.as_ref().map(|r| r.routes.database()))
    }
    pub(crate) fn prepare(
        &self,
        selected: &super::registry::AgentModelSelection,
    ) -> Result<crate::llm::runtime::PreparedModel, String> {
        if let Some(runtime) = self
            .runtime
            .lock()
            .map_err(|_| "LLM_RUNTIME_UNAVAILABLE")?
            .clone()
        {
            return runtime.prepare_model(
                &crate::llm::routes::ModelSelection {
                    route_id: selected.provider.id.clone(),
                    model_id: selected.provider.model.clone(),
                    reasoning_effort: selected.provider.reasoning_effort.clone(),
                },
                Arc::new(self.images.clone()),
            );
        }
        #[cfg(test)]
        return Ok(crate::llm::runtime::PreparedModel {
            provider: selected.provider.clone(),
            adapter: selected.adapter.clone(),
            route: crate::llm::runtime::fixture_route(&selected.provider),
            images: Some(Arc::new(self.images.clone())),
        });
        #[cfg(not(test))]
        Err("LLM_RUNTIME_UNAVAILABLE".into())
    }

    pub(crate) fn prepare_utility(
        &self,
        primary: &super::registry::AgentModelSelection,
    ) -> Result<crate::llm::runtime::PreparedModel, String> {
        if let Some(runtime) = self
            .runtime
            .lock()
            .map_err(|_| "LLM_RUNTIME_UNAVAILABLE")?
            .clone()
        {
            if let Ok(snapshot) = runtime.routes.snapshot() {
                if let Some(utility) = &snapshot.utility_selection {
                    if let Ok(prepared) =
                        runtime.prepare_model(utility, Arc::new(self.images.clone()))
                    {
                        return Ok(prepared);
                    }
                }
            }
        }
        self.prepare(primary)
    }

    pub(crate) fn prepare_fallback(
        &self,
        route: &crate::llm::routes::ProviderRoute,
    ) -> Option<crate::llm::runtime::PreparedModel> {
        let fallback = route.fallback_selection.as_ref()?;
        if fallback.route_id == route.id {
            return None;
        }
        let runtime = self.runtime.lock().ok()?.clone()?;
        runtime
            .prepare_model(fallback, Arc::new(self.images.clone()))
            .ok()
    }

    pub(crate) fn prepare_from_session_selection(
        &self,
        selected: &super::AgentSubagentModel,
    ) -> Result<crate::llm::runtime::PreparedModel, String> {
        let runtime = self
            .runtime
            .lock()
            .map_err(|_| "LLM_RUNTIME_UNAVAILABLE")?
            .clone()
            .ok_or_else(|| "LLM_RUNTIME_UNAVAILABLE".to_string())?;
        runtime.prepare_model(
            &crate::llm::routes::ModelSelection {
                route_id: selected.route_id.clone(),
                model_id: selected.model_id.clone(),
                reasoning_effort: selected.reasoning_effort.clone(),
            },
            Arc::new(self.images.clone()),
        )
    }

    pub(crate) fn prepare_configured_utility(&self) -> Option<crate::llm::runtime::PreparedModel> {
        let runtime = self.runtime.lock().ok()?.clone()?;
        let snapshot = runtime.routes.snapshot().ok()?;
        let utility = snapshot.utility_selection.as_ref()?;
        runtime
            .prepare_model(utility, Arc::new(self.images.clone()))
            .ok()
    }

    #[cfg(test)]
    pub(crate) fn with_factory(factory: Arc<dyn ModelAdapterFactory>) -> Self {
        Self {
            factory,
            images: Default::default(),
            runtime: Default::default(),
            test_configs: Default::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn register_test_config(&self, provider: AiProviderConfig) -> Result<(), String> {
        self.test_configs
            .lock()
            .map_err(|_| "MODEL_CONFIG_UNAVAILABLE".to_string())?
            .insert((provider.id.clone(), provider.model.clone()), provider);
        Ok(())
    }

    pub(crate) fn restore_selection(
        &self,
        selected: &super::AgentSubagentModel,
    ) -> Result<AiProviderConfig, String> {
        let runtime = self
            .runtime
            .lock()
            .map_err(|_| "LLM_RUNTIME_UNAVAILABLE")?
            .clone();
        if let Some(runtime) = runtime {
            let snapshot = runtime.routes.snapshot()?;
            return snapshot.route(&selected.route_id)?.provider(
                &crate::llm::routes::ModelSelection {
                    route_id: selected.route_id.clone(),
                    model_id: selected.model_id.clone(),
                    reasoning_effort: selected.reasoning_effort.clone(),
                },
            );
        }
        #[cfg(test)]
        {
            return self
                .test_configs
                .lock()
                .map_err(|_| "MODEL_CONFIG_UNAVAILABLE")?
                .get(&(selected.route_id.clone(), selected.model_id.clone()))
                .cloned()
                .ok_or("UNKNOWN_ROUTE".into());
        }
        #[cfg(not(test))]
        Err("LLM_RUNTIME_UNAVAILABLE".into())
    }

    pub(crate) fn resolve(
        &self,
        provider: AiProviderConfig,
        _api_key: Option<String>,
    ) -> Result<Arc<dyn ModelAdapter>, String> {
        if let Some(runtime) = self
            .runtime
            .lock()
            .map_err(|_| "LLM_RUNTIME_UNAVAILABLE")?
            .clone()
        {
            return Ok(runtime
                .prepare_model(
                    &crate::llm::routes::ModelSelection {
                        route_id: provider.id.clone(),
                        model_id: provider.model.clone(),
                        reasoning_effort: provider.reasoning_effort.clone(),
                    },
                    Arc::new(self.images.clone()),
                )?
                .adapter);
        }
        #[cfg(test)]
        self.test_configs
            .lock()
            .map_err(|_| "MODEL_CONFIG_UNAVAILABLE")?
            .insert(
                (provider.id.clone(), provider.model.clone()),
                provider.clone(),
            );
        #[cfg(not(test))]
        return Err("LLM_RUNTIME_UNAVAILABLE".into());
        #[cfg(test)]
        {
            if let Some(policy) = provider.retry_policy {
                policy.validate()?;
            }
            Ok(Arc::new(ImageResolvingAdapter {
                inner: self.factory.create(provider.clone(), _api_key)?,
                images: Arc::new(self.images.clone()),
                provider,
            }))
        }
    }
}

impl RequestImageResolver for super::images::ImageStore {
    fn resolve_request(
        &self,
        provider: &AiProviderConfig,
        request: &mut ModelRequest,
        cancellation: &tokio_util::sync::CancellationToken,
    ) -> Result<(), String> {
        super::images::ImageStore::resolve_request(self, provider, request, cancellation)
    }
}
pub(crate) fn recorded_tool_call(call: ModelToolCall) -> RecordedToolCall {
    RecordedToolCall {
        call_id: call.call_id,
        provider_call_id: call.provider_call_id,
        arguments: recorded_tool_arguments(&call.name, &call.arguments),
        name: call.name,
        native_name: None,
        title: None,
        effect: None,
        target: None,
    }
}

pub(crate) fn recorded_tool_arguments(
    tool_name: &str,
    arguments: &serde_json::Value,
) -> serde_json::Value {
    if tool_name == "write_terminal_input" {
        let input_kind = arguments
            .get("inputKind")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown");
        let byte_length = arguments
            .get("text")
            .and_then(serde_json::Value::as_str)
            .map(str::len);
        return serde_json::json!({
            "inputKind": input_kind,
            "key": arguments.get("key").and_then(serde_json::Value::as_str),
            "byteLength": byte_length,
            "contentPersisted": false,
        });
    }
    if tool_name == "write_process_input" {
        return serde_json::json!({
            "processHandle": arguments.get("processHandle").and_then(serde_json::Value::as_str),
            "close": arguments.get("close").and_then(serde_json::Value::as_bool),
            "byteLength": arguments.get("input").and_then(serde_json::Value::as_str).map(str::len),
            "contentPersisted": false,
        });
    }
    if matches!(
        tool_name,
        "wait_terminal" | crate::terminal_vim_bridge::INSERT
    ) {
        if let Some(text) = arguments.get("text").and_then(serde_json::Value::as_str) {
            let mut recorded = arguments.as_object().cloned().unwrap_or_default();
            recorded.remove("text");
            recorded.insert("textProvided".into(), true.into());
            recorded.insert("textByteLength".into(), text.len().into());
            recorded.insert("contentPersisted".into(), false.into());
            return serde_json::Value::Object(recorded);
        }
    }
    arguments.clone()
}

pub(crate) fn tool_call_arguments_are_ephemeral(
    tool_name: &str,
    arguments: &serde_json::Value,
) -> bool {
    tool_name == "write_terminal_input"
        || tool_name == "write_process_input"
        || tool_name == crate::terminal_vim_bridge::INSERT
        || (tool_name == "wait_terminal" && arguments.get("text").is_some())
}

pub(crate) fn recorded_tool_call_omits_replay(call: &RecordedToolCall) -> bool {
    let Some(arguments) = call.arguments.as_object() else {
        return false;
    };
    if arguments.contains_key("text")
        || arguments.contains_key("input")
        || arguments
            .get("contentPersisted")
            .and_then(serde_json::Value::as_bool)
            != Some(false)
    {
        return false;
    }
    match call.name.as_str() {
        "write_terminal_input" => {
            arguments.len() == 4
                && arguments
                    .get("inputKind")
                    .is_some_and(serde_json::Value::is_string)
                && arguments
                    .get("key")
                    .is_some_and(|value| value.is_null() || value.is_string())
                && arguments
                    .get("byteLength")
                    .is_some_and(|value| value.is_null() || value.as_u64().is_some())
        }
        "wait_terminal" | crate::terminal_vim_bridge::INSERT => {
            arguments
                .get("textProvided")
                .and_then(serde_json::Value::as_bool)
                == Some(true)
                && arguments
                    .get("textByteLength")
                    .and_then(serde_json::Value::as_u64)
                    .is_some()
        }
        "write_process_input" => {
            arguments.len() == 4
                && arguments
                    .get("processHandle")
                    .is_some_and(serde_json::Value::is_string)
                && arguments
                    .get("close")
                    .is_some_and(|value| value.is_null() || value.is_boolean())
                && arguments
                    .get("byteLength")
                    .is_some_and(|value| value.is_null() || value.as_u64().is_some())
        }
        _ => false,
    }
}

const OMITTED_TERMINAL_INPUT: &str = "[ephemeral terminal input omitted]";
const OMITTED_TERMINAL_MATCH: &str = "[ephemeral terminal match text omitted]";
const OMITTED_PROCESS_INPUT: &str = "[ephemeral process input omitted]";

pub(crate) fn reject_omitted_input_replay(
    tool_name: &str,
    arguments: &serde_json::Value,
) -> Result<(), String> {
    let field = match tool_name {
        "write_terminal_input" | "wait_terminal" => "text",
        "write_process_input" => "input",
        "run_terminal_command" | "exec_command" => "command",
        _ => return Ok(()),
    };
    if arguments.get("historicalInput").is_some()
        || arguments
            .get(field)
            .and_then(serde_json::Value::as_str)
            .is_some_and(|text| {
                [
                    OMITTED_TERMINAL_INPUT,
                    OMITTED_TERMINAL_MATCH,
                    OMITTED_PROCESS_INPUT,
                ]
                .iter()
                .any(|placeholder| text.contains(placeholder))
                    || serde_json::from_str::<serde_json::Value>(text)
                        .is_ok_and(|value| value.get("historicalInput").is_some())
            })
    {
        return Err("ephemeralInputUnavailable: no input was executed; historical input is unavailable. Do not retry these arguments. Read current terminal/process state and reconstruct actual input from the task, or report that the input is unavailable.".into());
    }
    Ok(())
}

fn model_history_tool_arguments(call: &RecordedToolCall) -> serde_json::Value {
    if call.name == "run_terminal_command" {
        if let Some(id) = call
            .arguments
            .pointer("/sudoOperation/id")
            .and_then(serde_json::Value::as_str)
        {
            let mut arguments = serde_json::json!({
                "sudoOperationId": id,
                "explanation": call.arguments["explanation"],
            });
            if let Some(timeout) = call.arguments.get("timeoutMs") {
                arguments["timeoutMs"] = timeout.clone();
            }
            return arguments;
        }
    }
    if !recorded_tool_call_omits_replay(call)
        && reject_omitted_input_replay(&call.name, &call.arguments).is_ok()
    {
        return call.arguments.clone();
    }
    // History preserves the call/result identity, not an executable tool payload.
    // Never put an omission marker (or an empty substitute) in an input field.
    serde_json::json!({ "historicalInput": { "available": false, "replayable": false } })
}

#[cfg(test)]
mod stage_c_tests {
    use super::*;
    use crate::llm::routes::{ModelSelection, ProviderRoute, RouteAuth, RouteStore, RouteTimeouts};
    use std::collections::BTreeMap;

    #[test]
    fn referenced_chat_is_rendered_for_text_and_image_history_without_mutating_surface() {
        let content = r#"{"shellspanDocumentMessage":1,"text":"Summarize the referenced chat","documents":[{"id":"chat","name":"history.txt","size":12,"text":"Prior chat text","chatTitle":"History"}]}"#;
        let surface = AgentSurfaceSnapshot {
            generation: 1,
            replaced_through_seq: None,
            messages: vec![
                AgentSurfaceMessage::User {
                    message_id: "text".into(),
                    content: content.into(),
                    source: super::super::AgentMessageSource::user(),
                },
                AgentSurfaceMessage::UserImages {
                    message_id: "images".into(),
                    content: content.into(),
                    source: super::super::AgentMessageSource::user(),
                    images: Vec::new(),
                },
            ],
        };
        let original = surface.clone();
        let request =
            ModelRequest::from_surface("reference".into(), &surface, String::new(), vec![]);
        assert_eq!(request.messages.len(), 2);
        for message in &request.messages {
            let (ModelMessage::User { content } | ModelMessage::UserImages { content, .. }) =
                message
            else {
                panic!("expected user message");
            };
            assert!(content.contains("historical conversation explicitly referenced by the user"));
            assert!(content.contains("Prior chat text"));
            assert!(content.ends_with("Current user request:\nSummarize the referenced chat"));
        }
        assert_eq!(surface, original);
    }

    #[test]
    fn rejected_legacy_commands_do_not_reintroduce_omission_markers_into_history() {
        let mut call = recorded_tool_call(ModelToolCall {
            call_id: "legacy-rejection".into(),
            provider_call_id: None,
            name: "exec_command".into(),
            arguments: serde_json::json!({ "command": OMITTED_TERMINAL_INPUT }),
        });
        let receipt = model_history_tool_arguments(&call);
        assert!(receipt.get("historicalInput").is_some());
        assert!(receipt.get("command").is_none());
        assert!(reject_omitted_input_replay(
            "write_terminal_input",
            &serde_json::json!({
                "inputKind": "text", "text": receipt.to_string(),
            })
        )
        .is_err());
        call.arguments = serde_json::json!({ "command": "pwd" });
        assert_eq!(model_history_tool_arguments(&call), call.arguments);
    }

    #[test]
    fn terminal_input_and_wait_text_are_not_retained_in_recorded_tool_calls() {
        let write = recorded_tool_call(ModelToolCall {
            call_id: "write".into(),
            provider_call_id: None,
            name: "write_terminal_input".into(),
            arguments: serde_json::json!({
                "inputKind": "paste",
                "text": "ephemeral-terminal-value",
            }),
        });
        let wait = recorded_tool_call(ModelToolCall {
            call_id: "wait".into(),
            provider_call_id: None,
            name: "wait_terminal".into(),
            arguments: serde_json::json!({
                "text": "ephemeral-terminal-value",
                "timeoutMs": 1000,
            }),
        });
        let recorded = serde_json::to_string(&(&write, &wait)).unwrap();
        assert!(!recorded.contains("ephemeral-terminal-value"));
        assert!(recorded.contains("contentPersisted"));
        assert!(recorded.contains("textByteLength"));
        assert!(recorded_tool_call_omits_replay(&write));
        assert!(recorded_tool_call_omits_replay(&wait));

        let ordinary_wait = recorded_tool_call(ModelToolCall {
            call_id: "wait-without-text".into(),
            provider_call_id: None,
            name: "wait_terminal".into(),
            arguments: serde_json::json!({
                "afterScreenVersion": 1,
                "timeoutMs": 1000,
            }),
        });
        assert!(!recorded_tool_call_omits_replay(&ordinary_wait));

        let mut unredacted_write = write;
        unredacted_write.arguments["text"] = "must-not-be-durable".into();
        assert!(!recorded_tool_call_omits_replay(&unredacted_write));
    }

    #[test]
    fn process_input_history_contains_only_a_non_executable_receipt() {
        let call = recorded_tool_call(ModelToolCall {
            call_id: "process-input".into(),
            provider_call_id: None,
            name: "write_process_input".into(),
            arguments: serde_json::json!({
                "processHandle": "proc-0123456789abcdef0123456789abcdef",
                "input": "private-process-input",
                "close": true,
            }),
        });
        let encoded = serde_json::to_string(&call).unwrap();
        assert!(!encoded.contains("private-process-input"));
        assert!(recorded_tool_call_omits_replay(&call));
        assert!(tool_call_arguments_are_ephemeral(
            "write_process_input",
            &serde_json::json!({ "input": "private-process-input" }),
        ));
        assert_eq!(
            model_history_tool_arguments(&call),
            serde_json::json!({
                "historicalInput": { "available": false, "replayable": false },
            })
        );
    }

    #[test]
    fn ephemeral_terminal_receipts_preserve_pairs_without_executable_input() {
        let write = recorded_tool_call(ModelToolCall {
            call_id: "write".into(),
            provider_call_id: None,
            name: "write_terminal_input".into(),
            arguments: serde_json::json!({
                "inputKind": "paste",
                "text": "private-terminal-input",
            }),
        });
        let wait = recorded_tool_call(ModelToolCall {
            call_id: "wait".into(),
            provider_call_id: None,
            name: "wait_terminal".into(),
            arguments: serde_json::json!({
                "text": "private-terminal-match",
                "caseSensitive": true,
                "timeoutMs": 1000,
            }),
        });
        let invalid_key = recorded_tool_call(ModelToolCall {
            call_id: "invalid-key".into(),
            provider_call_id: None,
            name: "write_terminal_input".into(),
            arguments: serde_json::json!({
                "inputKind": "key",
                "key": "return",
            }),
        });
        let polluted_wait = recorded_tool_call(ModelToolCall {
            call_id: "polluted-wait".into(),
            provider_call_id: None,
            name: "wait_terminal".into(),
            arguments: serde_json::json!({
                "text": "private-polluted-match",
                "byteLength": 24,
                "timeoutMs": 70000,
            }),
        });
        let surface = AgentSurfaceSnapshot {
            generation: 1,
            replaced_through_seq: None,
            messages: vec![
                AgentSurfaceMessage::Assistant {
                    message_id: "assistant".into(),
                    content: vec![
                        AgentAssistantContentBlock::ToolCall {
                            call: Box::new(write),
                        },
                        AgentAssistantContentBlock::ToolCall {
                            call: Box::new(wait),
                        },
                        AgentAssistantContentBlock::ToolCall {
                            call: Box::new(invalid_key),
                        },
                        AgentAssistantContentBlock::ToolCall {
                            call: Box::new(polluted_wait),
                        },
                    ],
                    interrupted: false,
                    replay: None,
                },
                AgentSurfaceMessage::Tool {
                    call_id: "write".into(),
                    name: "write_terminal_input".into(),
                    status: crate::agent_runtime::AgentToolResultStatus::Completed,
                    content: "accepted".into(),
                },
                AgentSurfaceMessage::Tool {
                    call_id: "wait".into(),
                    name: "wait_terminal".into(),
                    status: crate::agent_runtime::AgentToolResultStatus::Completed,
                    content: "observed".into(),
                },
                AgentSurfaceMessage::Tool {
                    call_id: "invalid-key".into(),
                    name: "write_terminal_input".into(),
                    status: crate::agent_runtime::AgentToolResultStatus::Rejected,
                    content: "rejected".into(),
                },
                AgentSurfaceMessage::Tool {
                    call_id: "polluted-wait".into(),
                    name: "wait_terminal".into(),
                    status: crate::agent_runtime::AgentToolResultStatus::Rejected,
                    content: "rejected".into(),
                },
            ],
        };

        let request =
            ModelRequest::from_surface("request".into(), &surface, "system".into(), Vec::new());
        assert!(request
            .system_prompt
            .contains("Only historical content was omitted"));
        assert!(request.system_prompt.contains("Never copy these receipts"));
        let ModelMessage::Assistant { content, .. } = &request.messages[0] else {
            panic!("expected assistant history")
        };
        for (index, block) in content.iter().enumerate() {
            let ModelContentBlock::ToolCall { call } = block else {
                panic!("expected historical tool call");
            };
            assert_eq!(
                call.arguments,
                serde_json::json!({
                    "historicalInput": { "available": false, "replayable": false },
                })
            );
            assert!(reject_omitted_input_replay(&call.name, &call.arguments).is_err());
            assert!(
                matches!(&request.messages[index + 1], ModelMessage::Tool { call_id, .. } if call_id == &call.call_id)
            );
        }
        let encoded = serde_json::to_string(&request.messages).unwrap();
        assert!(!encoded.contains("private-terminal-input"));
        assert!(!encoded.contains("private-terminal-match"));
        assert!(!encoded.contains("private-polluted-match"));
        assert!(!encoded.contains("\"return\""));
        assert!(!encoded.contains("byteLength"));
        assert!(!encoded.contains("contentPersisted"));
        assert!(!encoded.contains("textProvided"));
        assert!(!encoded.contains("textByteLength"));
        assert!(!encoded.contains(OMITTED_TERMINAL_INPUT));
        assert!(!encoded.contains(OMITTED_TERMINAL_MATCH));
    }

    #[test]
    fn cold_subagent_resolves_only_its_versioned_route_credential() {
        let dir = tempfile::tempdir().unwrap();
        let database = crate::db::Database::open(&dir.path().join("routes.db")).unwrap();
        let credentials = crate::keychain::CredentialManager::in_memory_for_tests();
        let routes = RouteStore::open(database, credentials.clone()).unwrap();
        let definition = crate::llm::catalog::fixture_definition(
            crate::ai::AiProviderKind::OpenAiCompatible,
            8192,
        );
        let selection = ModelSelection {
            route_id: "child-route".into(),
            model_id: "child-model".into(),
            reasoning_effort: None,
        };
        let route = ProviderRoute {
            id: "child-route".into(),
            revision: 1,
            display_name: "Child".into(),
            adapter_id: "chat-completions".into(),
            base_url: "https://example.com".into(),
            auth: RouteAuth::Keychain {
                reference: "pending".into(),
            },
            replay_domain_id: "pending".into(),
            preset_id: "generic".into(),
            models: Some(BTreeMap::from([("child-model".into(), definition)])),
            model_overrides: None,
            defaults: Some(selection.clone()),
            fallback_selection: None,
            retry_policy: Default::default(),
            timeouts: RouteTimeouts::default(),
        };
        let published = routes
            .save(
                vec![route],
                Some(selection.clone()),
                1,
                BTreeMap::from([("child-route".into(), "child-secret".into())]),
            )
            .unwrap();
        let reference = match &published.route("child-route").unwrap().auth {
            RouteAuth::Keychain { reference } => reference.clone(),
            _ => panic!(),
        };
        let registry = ModelRegistry::default();
        registry
            .configure_llm(crate::llm::runtime::LlmRuntime { routes })
            .unwrap();
        let descriptor = super::super::AgentSubagentModel {
            route_id: selection.route_id,
            model_id: selection.model_id,
            reasoning_effort: None,
            route_revision: Some(published.revision),
        };
        let restored = registry.restore_selection(&descriptor).unwrap();
        assert!(registry.resolve(restored.clone(), None).is_ok());
        credentials
            .delete_credential(crate::keychain::AI_KEY_SERVICE, &reference)
            .unwrap();
        assert!(
            matches!(registry.resolve(restored,None),Err(error) if error=="MISSING_CREDENTIAL")
        );
    }

    #[test]
    fn historical_input_guidance_is_scoped_to_applicable_tools_or_receipts_with_heading() {
        let empty_surface = AgentSurfaceSnapshot {
            generation: 0,
            replaced_through_seq: None,
            messages: Vec::new(),
        };
        let without_terminal = ModelRequest::from_surface(
            "ask-only".into(),
            &empty_surface,
            "## Identity\nAsk".into(),
            vec![AgentRequestToolSchema {
                name: "ask_user_question".into(),
                description: String::new(),
                input_schema: serde_json::json!({"type": "object"}),
            }],
        );
        assert!(!without_terminal
            .system_prompt
            .contains("## Historical tool inputs"));
        assert!(!without_terminal.system_prompt.contains("historicalInput"));

        let with_terminal = ModelRequest::from_surface(
            "terminal".into(),
            &empty_surface,
            "## Identity\nAgent".into(),
            vec![AgentRequestToolSchema {
                name: "run_terminal_command".into(),
                description: String::new(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": { "command": { "type": "string" } }
                }),
            }],
        );
        assert!(with_terminal
            .system_prompt
            .contains("\n\n## Historical tool inputs\nHistorical tool arguments"));

        let with_restricted_sudo = ModelRequest::from_surface(
            "sudo-only".into(),
            &empty_surface,
            "## Identity\nAgent".into(),
            vec![AgentRequestToolSchema {
                name: "run_terminal_command".into(),
                description: String::new(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": { "sudoOperationId": { "type": "string" } }
                }),
            }],
        );
        assert!(!with_restricted_sudo
            .system_prompt
            .contains("## Historical tool inputs"));
    }
}
