use super::*;
use crate::terminal_broker::{TerminalGeometry, TerminalSessionBroker, TerminalTransportKind};
use crate::terminal_integration::{TerminalIntegrationControlEvent as Event, TerminalShellKind};

fn ready_terminal(broker: &TerminalSessionBroker, id: &str, predecessor: Option<&str>) {
    broker
        .attach_transport(
            id,
            predecessor,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(120, 30),
        )
        .unwrap();
    broker
        .register_integration_channel(id, id, TerminalShellKind::Bash)
        .unwrap();
    for event in [
        Event::Ready {
            shell: TerminalShellKind::Bash,
        },
        Event::PromptStart {
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
        },
        Event::NativeInput { enabled: true },
        Event::NativeCheckpointMode { enabled: true },
        Event::NativePrivateControl { enabled: true },
        Event::NativeJobs { enabled: true },
        Event::PromptEnd,
    ] {
        broker.accept_integration_event(id, id, event).unwrap();
    }
}

fn quarantined_terminal(broker: &TerminalSessionBroker) -> String {
    ready_terminal(broker, "terminal", None);
    broker
        .acquire_agent_lease("terminal", "agent", "task", "operation")
        .unwrap();
    broker
        .require_native_input_recovery("terminal", "operation")
        .unwrap();
    broker
        .acquire_agent_lease("terminal", "agent", "task", "next-operation")
        .unwrap_err()
}

fn recovery_pipeline() -> (tempfile::TempDir, AgentToolPipeline, NativeToolRequest) {
    let root = tempfile::tempdir().unwrap();
    let sessions = AgentSessionStore::default();
    sessions.configure(root.path().to_path_buf()).unwrap();
    let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
        "kind": "local", "targetId": "terminal", "sessionId": "terminal",
    }))
    .unwrap();
    sessions
        .create(
            serde_json::from_value(serde_json::json!({
                "sessionId": "agent", "taskId": "task", "goal": "Inspect current directory",
                "target": target, "permissionMode": "operator", "executionSurface": "boundTerminal",
            }))
            .unwrap(),
        )
        .unwrap();
    sessions
        .append(
            "agent",
            Some("turn".into()),
            None,
            AgentSessionEventPayload::TurnStart,
        )
        .unwrap();
    let pipeline = AgentToolPipeline::new(
        Default::default(),
        sessions,
        Default::default(),
        Arc::new(NativeToolRuntimeSlot::default()),
        Default::default(),
        Default::default(),
        Default::default(),
    );
    let request = NativeToolRequest {
        session_id: "agent".into(),
        task_id: "task".into(),
        goal: "Inspect current directory".into(),
        success_criteria: vec![],
        turn_id: "turn".into(),
        step_id: "step".into(),
        request_id: "request".into(),
        model_call: ModelToolCall {
            call_id: "call".into(),
            provider_call_id: None,
            name: "run_terminal_command".into(),
            arguments: serde_json::json!({"command":"pwd", "explanation":"Inspect current directory"}),
        },
        scratch_target: target.clone(),
        target,
        permission_mode: super::super::AgentSessionPermissionMode::Operator,
        execution_surface: super::super::AgentExecutionSurface::BoundTerminal,
    };
    (root, pipeline, request)
}

#[test]
fn terminal_execution_capabilities_follow_recovery_and_new_generation() {
    let broker = TerminalSessionBroker::phase3_enabled_for_test(4096);
    ready_terminal(&broker, "terminal", None);
    let (_root, pipeline, _) = recovery_pipeline();
    let header = pipeline.sessions.snapshot("agent").unwrap().header;
    let build = |state: Option<&crate::terminal_broker::TerminalExecutionCapabilities>| {
        let mut assembly =
            super::super::assemble_model_input(&header, super::super::default_model_tools());
        super::super::prompt::apply_terminal_execution_context(&header, state, &mut assembly);
        assembly
    };
    let before = broker.execution_capabilities("terminal").unwrap();
    assert!(build(Some(&before))
        .context
        .last()
        .unwrap()
        .content
        .contains("nativeScriptInput=true; nativeJobControl=true; boundCommandReady=true"));
    broker
        .acquire_agent_lease("terminal", "agent", "task", "operation")
        .unwrap();
    broker
        .require_native_input_recovery("terminal", "operation")
        .unwrap();
    let blocked = broker.execution_capabilities("terminal").unwrap();
    assert!(blocked.input_recovery_required);
    let assembly = build(Some(&blocked));
    let current = &assembly.context.last().unwrap().content;
    assert!(current.contains("\"nativeScriptInput\":false"));
    assert!(current.contains("\"nativeJobControl\":false"));
    assert!(current.contains("\"inputRecoveryRequired\":true"));
    assert!(build(None)
        .context
        .last()
        .unwrap()
        .content
        .contains("\"nativeScriptInput\":false"));
    broker
        .close_transport(
            "terminal",
            crate::terminal_broker::TerminalGenerationCloseReason::TransportDisconnected,
        )
        .unwrap();
    ready_terminal(&broker, "reconnected", Some("terminal"));
    let after = broker.execution_capabilities("reconnected").unwrap();
    assert!(after.terminal_generation > before.terminal_generation);
    assert!(!after.input_recovery_required);
    assert!(build(Some(&after))
        .context
        .last()
        .unwrap()
        .content
        .contains("\"nativeScriptInput\":true"));
}

#[test]
fn terminal_recovery_rejection_stops_admission_and_pauses_queued_input() {
    use crate::llm::adapter::ModelAdapterFactory;
    let broker = TerminalSessionBroker::phase3_enabled_for_test(4096);
    let error = quarantined_terminal(&broker);
    let (_root, pipeline, request) = recovery_pipeline();
    assert_eq!(
        pipeline
            .commit_prepare_failure(&request, &error)
            .unwrap_err(),
        error
    );
    let provider = crate::ai::AiProviderConfig {
        model_definition: None,
        retry_policy: None,
        profile: "ollama".into(),
        id: "local".into(),
        kind: crate::ai::AiProviderKind::Ollama,
        base_url: "http://127.0.0.1:11434".into(),
        model: "deepseek-r1".into(),
        reasoning_effort: None,
        requires_api_key: false,
        api_key: None,
    };
    let adapter = crate::llm::registry::HttpModelAdapterFactory
        .create(provider.clone(), None)
        .unwrap();
    let handle = pipeline
        .agents
        .attach(pipeline.sessions.clone(), "agent".into(), provider, adapter)
        .unwrap();
    let entry = handle.entry();
    entry
        .set_scope(Some(AgentActiveScope {
            turn_id: "turn".into(),
            step_id: Some("step".into()),
        }))
        .unwrap();
    pipeline
        .sessions
        .enqueue(
            "agent",
            AgentInboxLane::NextTurn,
            AgentInboxMessage {
                message_id: "queued".into(),
                client_submission_id: Some("queued".into()),
                content: "Continue inspection".into(),
                source: AgentMessageSource::user(),
                terminal_context: None,
                images: vec![],
            },
        )
        .unwrap();
    pipeline
        .mark_terminal_execution_blocked(&entry, &error)
        .unwrap();
    let snapshot = pipeline.sessions.snapshot("agent").unwrap();
    assert!(!snapshot.ended);
    assert_eq!(snapshot.status, AgentSessionStatus::Idle);
    assert!(snapshot.inbox.paused_ids.contains(&"queued".into()));
    let events = pipeline.sessions.all_events("agent").unwrap();
    assert!(!events.iter().any(|event| matches!(
        event.payload,
        AgentSessionEventPayload::ToolExecution { .. }
    )));
    assert!(events.iter().any(|event| matches!(&event.payload, AgentSessionEventPayload::TurnEnd { reason } if reason == &error)));
    assert!(events.iter().any(|event| matches!(&event.payload, AgentSessionEventPayload::ToolResult { data: Some(data), .. } if data["retryable"] == false && data["executed"] == false && data["recoveryAction"] == "reconnectTerminal")));
}

#[test]
fn terminal_recovery_result_propagates_after_the_result_is_committed() {
    let broker = TerminalSessionBroker::phase3_enabled_for_test(4096);
    let error = quarantined_terminal(&broker);
    let (_root, pipeline, request) = recovery_pipeline();
    let mut call = super::super::recorded_tool_call(request.model_call.clone());
    call.native_name = Some("terminal_execute".into());
    call.target = Some(request.target.clone());
    call.effect = Some(AgentSessionEffect::ReadOnly);
    let preparation = NativeToolPreparation {
        token: "unused".into(),
        call,
        requires_approval: false,
        prompt: String::new(),
        expires_at_unix_ms: u64::MAX,
        idempotency: NativeToolIdempotency::Conditional,
        parallel: false,
        exclusive: true,
    };
    pipeline
        .append_auto_approved_call(&request, &preparation)
        .unwrap();
    pipeline
        .append_execution_dispatch(&request, &preparation)
        .unwrap();
    assert_eq!(
        pipeline
            .finish_native(&request, &preparation, Ok(Err(error.clone())))
            .unwrap_err(),
        error
    );
    let events = pipeline.sessions.all_events("agent").unwrap();
    assert_eq!(events.iter().filter(|event| matches!(&event.payload, AgentSessionEventPayload::ToolResult { summary, .. } if summary == &error)).count(), 1);
}

#[test]
fn quarantined_terminal_rejects_short_and_native_scripts_before_any_input() {
    use crate::agent_runtime::{TerminalExecuteRegistry, TerminalLeaseManager};
    let broker = TerminalSessionBroker::phase3_enabled_for_test(4096);
    quarantined_terminal(&broker);
    let registry =
        TerminalExecuteRegistry::new(TerminalLeaseManager::new(broker.clone()), broker.clone());
    let sessions = crate::models::SessionManager::default();
    let before = broker
        .snapshot(Some("terminal"))
        .unwrap()
        .session
        .unwrap()
        .next_input_sequence;
    for source in [
        "pwd".to_string(),
        "printf one\nprintf two".to_string(),
        "x".repeat(513),
    ] {
        let error = registry
            .start(
                &sessions, "terminal", "agent", "task", "retry", &source, "\r",
            )
            .unwrap_err();
        assert!(super::super::terminal_execution_needs_user_action(&error));
        assert!(!registry.has_operation("terminal").unwrap());
    }
    assert_eq!(
        broker
            .snapshot(Some("terminal"))
            .unwrap()
            .session
            .unwrap()
            .next_input_sequence,
        before
    );
}

#[test]
fn direct_requirement_is_non_retryable_and_ordinary_failures_remain_ordinary() {
    let (_root, pipeline, request) = recovery_pipeline();
    let error = "TERMINAL_DIRECT_REQUIRED: explicitly switch the session to direct before retrying";
    assert_eq!(
        pipeline
            .commit_prepare_failure(&request, error)
            .unwrap_err(),
        error
    );
    for ordinary in [
        "TERMINAL_INPUT_UNSUPPORTED: editor unavailable",
        "exit status 1",
        "TERMINAL_INPUT_RECOVERY_REQUIRED_OTHER",
    ] {
        assert!(!super::super::terminal_execution_needs_user_action(
            ordinary
        ));
    }
}

struct StubTerminalCapabilitiesRuntime {
    response: Result<Option<crate::terminal_broker::TerminalExecutionCapabilities>, String>,
}

impl NativeToolRuntime for StubTerminalCapabilitiesRuntime {
    fn prepare(&self, _request: NativeToolRequest) -> Result<NativeToolPreparation, String> {
        Err("unused".into())
    }

    fn execute(
        &self,
        _token: &str,
        _approved: bool,
        _cancellation: tokio_util::sync::CancellationToken,
    ) -> Result<NativeToolResult, String> {
        Err("unused".into())
    }

    fn abandon(&self, _token: &str) {}

    fn terminal_execution_capabilities(
        &self,
        _transport_session_id: &str,
    ) -> Result<Option<crate::terminal_broker::TerminalExecutionCapabilities>, String> {
        self.response.clone()
    }
}

#[test]
fn closed_bound_terminal_stops_step_sync_even_during_observation_only() {
    let make_pipeline = |response: Result<
        Option<crate::terminal_broker::TerminalExecutionCapabilities>,
        String,
    >| {
        let root = tempfile::tempdir().unwrap();
        let sessions = AgentSessionStore::default();
        sessions.configure(root.path().to_path_buf()).unwrap();
        let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
            "kind": "remote",
            "targetId": "terminal-remote",
            "sessionId": "remote-1",
            "host": "175.178.66.45",
            "port": 22,
            "username": "root",
        }))
        .unwrap();
        sessions
            .create(
                serde_json::from_value(serde_json::json!({
                    "sessionId": "agent",
                    "taskId": "task",
                    "goal": "Check rendering",
                    "target": target,
                    "permissionMode": "operator",
                    "executionSurface": "boundTerminal",
                }))
                .unwrap(),
            )
            .unwrap();
        sessions
            .append(
                "agent",
                Some("turn".into()),
                None,
                AgentSessionEventPayload::TurnStart,
            )
            .unwrap();
        let slot = Arc::new(NativeToolRuntimeSlot::default());
        slot.install(Arc::new(StubTerminalCapabilitiesRuntime { response }))
            .unwrap();
        let pipeline = AgentToolPipeline::new(
            Default::default(),
            sessions,
            Default::default(),
            slot,
            Default::default(),
            Default::default(),
            Default::default(),
        );
        let request = NativeToolRequest {
            session_id: "agent".into(),
            task_id: "task".into(),
            goal: "Check rendering".into(),
            success_criteria: vec![],
            turn_id: "turn".into(),
            step_id: "step-1".into(),
            request_id: "request-1".into(),
            model_call: ModelToolCall {
                call_id: "call-1".into(),
                provider_call_id: None,
                name: "run_terminal_command".into(),
                arguments: serde_json::json!({"command": "npm init -y", "explanation": "Init"}),
            },
            scratch_target: target.clone(),
            target: target.clone(),
            permission_mode: super::super::AgentSessionPermissionMode::Operator,
            execution_surface: super::super::AgentExecutionSurface::BoundTerminal,
        };
        let mut call = super::super::recorded_tool_call(request.model_call.clone());
        call.native_name = Some("terminal_execute".into());
        call.target = Some(target);
        call.effect = Some(AgentSessionEffect::ExternalSideEffect);
        let preparation = NativeToolPreparation {
            token: "unused".into(),
            call,
            requires_approval: false,
            prompt: String::new(),
            expires_at_unix_ms: u64::MAX,
            idempotency: NativeToolIdempotency::Conditional,
            parallel: false,
            exclusive: true,
        };
        pipeline
            .append_auto_approved_call(&request, &preparation)
            .unwrap();
        pipeline
            .append_execution_dispatch(&request, &preparation)
            .unwrap();
        pipeline
            .sessions
            .append(
                "agent",
                Some("turn".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::ToolResult {
                    call_id: "call-1".into(),
                    name: "run_terminal_command".into(),
                    status: AgentToolResultStatus::Uncertain,
                    summary: "Visible terminal command reached uncertain.".into(),
                    data: Some(serde_json::json!({"state": "uncertain"})),
                    evidence_refs: vec![],
                    duration_ms: Some(3165),
                },
            )
            .unwrap();
        (root, pipeline)
    };

    // 1. Stale transport after broker close_transport() fails fast with terminalTargetUnavailable.
    let (_root_stale, pipeline_stale) =
        make_pipeline(Err("TERMINAL_BROKER_STALE_TRANSPORT".into()));
    let snapshot = pipeline_stale.sessions.snapshot("agent").unwrap();
    let mut assembly =
        super::super::assemble_model_input(&snapshot.header, super::super::default_model_tools());
    let stale_err = pipeline_stale
        .sync_terminal_execution_context(&snapshot.header, &snapshot.surface, &mut assembly)
        .unwrap_err();
    assert!(
        super::super::is_terminal_target_unavailable(&stale_err),
        "unexpected error: {stale_err}"
    );
    assert!(
        !assembly
            .context
            .iter()
            .any(|item| item.source.label == "execution-observation-only"),
        "closed terminal must not inject observation-only instructions"
    );
    assert!(super::super::is_terminal_target_unavailable(
        &pipeline_stale
            .ensure_bound_terminal_open(&snapshot.header)
            .unwrap_err()
    ));

    // 2. Explicit open=false capabilities also fail fast with terminalTargetUnavailable.
    let closed_caps = crate::terminal_broker::TerminalExecutionCapabilities {
        terminal_generation: 1,
        open: false,
        shell: Some(TerminalShellKind::Bash),
        prompt_ready: false,
        integration_capabilities: vec![],
        input_recovery_required: true,
    };
    let (_root_closed, pipeline_closed) = make_pipeline(Ok(Some(closed_caps)));
    let snapshot = pipeline_closed.sessions.snapshot("agent").unwrap();
    let mut assembly =
        super::super::assemble_model_input(&snapshot.header, super::super::default_model_tools());
    let closed_err = pipeline_closed
        .sync_terminal_execution_context(&snapshot.header, &snapshot.surface, &mut assembly)
        .unwrap_err();
    assert!(super::super::is_terminal_target_unavailable(&closed_err));

    // 3. An open terminal requiring input recovery during observation-only still allows read-only inspection.
    let live_recovery_caps = crate::terminal_broker::TerminalExecutionCapabilities {
        terminal_generation: 1,
        open: true,
        shell: Some(TerminalShellKind::Bash),
        prompt_ready: false,
        integration_capabilities: vec![],
        input_recovery_required: true,
    };
    let (_root_live, pipeline_live) = make_pipeline(Ok(Some(live_recovery_caps)));
    let snapshot = pipeline_live.sessions.snapshot("agent").unwrap();
    let mut assembly =
        super::super::assemble_model_input(&snapshot.header, super::super::default_model_tools());
    pipeline_live
        .sync_terminal_execution_context(&snapshot.header, &snapshot.surface, &mut assembly)
        .unwrap();
    let observation_context = assembly
        .context
        .iter()
        .find(|item| item.source.label == "execution-observation-only")
        .expect("observation-only context should be injected");
    // Profileless remote target has no read_file/inspect_service/query_logs/probe_http.
    assert!(!observation_context.content.contains("read_file"));
    assert!(!observation_context.content.contains("probe_http"));
    assert!(observation_context
        .content
        .contains("Use only the authorized observation tools supplied in this request"));
    let spawn = assembly
        .tools
        .iter()
        .find(|tool| tool.name == "spawn_one_shot_agent")
        .expect("spawn_one_shot_agent remains available");
    let role_desc = spawn
        .input_schema
        .pointer("/properties/role/description")
        .and_then(serde_json::Value::as_str)
        .unwrap();
    for removed in [
        "write_file",
        "edit_file",
        "apply_patch",
        "trash_file",
        "write_process_input",
        "kill_process",
        "run_terminal_command",
    ] {
        assert!(
            !role_desc.contains(removed),
            "observation-only role description must not advertise removed tool {removed}"
        );
    }
}

#[test]
fn top_level_shell_exit_hazards_are_rejected_before_lease_or_pty_input() {
    use crate::agent_runtime::{TerminalExecuteRegistry, TerminalLeaseManager};
    use crate::terminal_command::protocol::InputMode;
    use crate::terminal_command::registration::VerifiedNativeProfile;
    use sha2::{Digest, Sha256};

    let dir = tempfile::tempdir().unwrap();
    let module = dir.path().join("adapter.so");
    std::fs::write(&module, b"fixture-module").unwrap();
    let module_sha = hex::encode(Sha256::digest(b"fixture-module"));
    let shell_sha = hex::encode(Sha256::digest(b"fixture-shell"));
    let profile = VerifiedNativeProfile::verify_remote(
        "gnu-bash-5.3-readline-8.3.6-linux-x86_64-glibc-2.28-native",
        &shell_sha,
        &shell_sha,
        &module,
        &module_sha,
        &module_sha,
    )
    .unwrap();
    let broker = TerminalSessionBroker::phase3_enabled_for_test(4096);
    broker
        .attach_transport_with_mode(
            "terminal",
            None,
            TerminalTransportKind::SshPty,
            TerminalGeometry::new(120, 30),
            InputMode::NativeInline,
        )
        .unwrap();
    broker.register_native_channel("terminal", profile).unwrap();
    let registry =
        TerminalExecuteRegistry::new(TerminalLeaseManager::new(broker.clone()), broker.clone());
    let sessions = crate::models::SessionManager::default();
    let before = broker
        .snapshot(Some("terminal"))
        .unwrap()
        .session
        .unwrap()
        .next_input_sequence;
    for source in ["set -e\necho hi", "exit 1", "exec bash"] {
        let error = registry
            .start(&sessions, "terminal", "agent", "task", "op-1", source, "\r")
            .unwrap_err();
        assert!(
            error.starts_with("TERMINAL_INPUT_UNSUPPORTED:"),
            "expected TERMINAL_INPUT_UNSUPPORTED for {source:?}, got {error}"
        );
        assert!(
            !super::super::terminal_execution_needs_user_action(&error),
            "guard rejection must stay recoverable: {error}"
        );
        assert!(!registry.has_operation("terminal").unwrap());
    }
    assert_eq!(
        broker
            .snapshot(Some("terminal"))
            .unwrap()
            .session
            .unwrap()
            .next_input_sequence,
        before
    );
}

#[test]
fn observation_only_blocks_write_terminal_input_before_schema_validation_and_includes_schema_otherwise(
) {
    let dir = tempfile::tempdir().unwrap();
    let target: AgentSessionTarget = serde_json::from_value(serde_json::json!({
        "kind": "local",
        "targetId": "terminal-local",
        "sessionId": "terminal",
        "label": "local",
        "cwd": "/tmp",
    }))
    .unwrap();
    let sessions = AgentSessionStore::default();
    sessions.configure(dir.path().to_path_buf()).unwrap();
    sessions
        .create(
            serde_json::from_value(serde_json::json!({
                "sessionId": "agent",
                "taskId": "task",
                "goal": "Check terminal",
                "target": target,
                "permissionMode": "operator",
                "executionSurface": "boundTerminal",
            }))
            .unwrap(),
        )
        .unwrap();
    sessions
        .append(
            "agent",
            Some("turn".into()),
            None,
            AgentSessionEventPayload::TurnStart,
        )
        .unwrap();
    let slot = Arc::new(NativeToolRuntimeSlot::default());
    slot.install(Arc::new(StubTerminalCapabilitiesRuntime {
        response: Ok(None),
    }))
    .unwrap();
    let pipeline = AgentToolPipeline::new(
        Default::default(),
        sessions.clone(),
        Default::default(),
        slot,
        Default::default(),
        Default::default(),
        Default::default(),
    );

    // Before uncertain execution, a schema-rejected write_terminal_input returns its inputSchema.
    let invalid_request = NativeToolRequest {
        session_id: "agent".into(),
        task_id: "task".into(),
        goal: "Quit pager".into(),
        success_criteria: vec![],
        turn_id: "turn".into(),
        step_id: "step-schema".into(),
        request_id: "request-schema".into(),
        model_call: ModelToolCall {
            call_id: "call-schema".into(),
            provider_call_id: None,
            name: "write_terminal_input".into(),
            arguments: serde_json::json!({"text": "q"}),
        },
        scratch_target: target.clone(),
        target: target.clone(),
        permission_mode: super::super::AgentSessionPermissionMode::Operator,
        execution_surface: super::super::AgentExecutionSurface::BoundTerminal,
    };
    pipeline
        .commit_prepare_failure(&invalid_request, "missing field `inputKind`")
        .unwrap();
    let schema_result = sessions
        .all_events("agent")
        .unwrap()
        .into_iter()
        .find_map(|event| match event.payload {
            AgentSessionEventPayload::ToolResult {
                call_id,
                status,
                data,
                ..
            } if call_id == "call-schema" => Some((status, data)),
            _ => None,
        })
        .unwrap();
    assert_eq!(schema_result.0, AgentToolResultStatus::Rejected);
    let schema_data = schema_result.1.unwrap();
    assert!(
        schema_data["inputSchema"]["properties"]["inputKind"].is_object(),
        "interactive terminal tool schema should be populated on normal preparation rejection: {schema_data}"
    );

    // Record an uncertain execution so the session enters execution-observation-only.
    let mut uncertain_call = super::super::recorded_tool_call(ModelToolCall {
        call_id: "call-uncertain".into(),
        provider_call_id: None,
        name: "run_terminal_command".into(),
        arguments: serde_json::json!({"command": "git log", "explanation": "Log"}),
    });
    uncertain_call.native_name = Some("terminal_execute".into());
    uncertain_call.target = Some(target.clone());
    uncertain_call.effect = Some(AgentSessionEffect::ExternalSideEffect);
    let uncertain_request = NativeToolRequest {
        session_id: "agent".into(),
        task_id: "task".into(),
        goal: "Check log".into(),
        success_criteria: vec![],
        turn_id: "turn".into(),
        step_id: "step-uncertain".into(),
        request_id: "request-uncertain".into(),
        model_call: ModelToolCall {
            call_id: "call-uncertain".into(),
            provider_call_id: None,
            name: "run_terminal_command".into(),
            arguments: serde_json::json!({"command": "git log", "explanation": "Log"}),
        },
        scratch_target: target.clone(),
        target: target.clone(),
        permission_mode: super::super::AgentSessionPermissionMode::Operator,
        execution_surface: super::super::AgentExecutionSurface::BoundTerminal,
    };
    let preparation = NativeToolPreparation {
        token: "unused".into(),
        call: uncertain_call,
        requires_approval: false,
        prompt: String::new(),
        expires_at_unix_ms: u64::MAX,
        idempotency: NativeToolIdempotency::Conditional,
        parallel: false,
        exclusive: true,
    };
    pipeline
        .append_auto_approved_call(&uncertain_request, &preparation)
        .unwrap();
    pipeline
        .append_execution_dispatch(&uncertain_request, &preparation)
        .unwrap();
    sessions
        .append(
            "agent",
            Some("turn".into()),
            Some("step-uncertain".into()),
            AgentSessionEventPayload::ToolResult {
                call_id: "call-uncertain".into(),
                name: "run_terminal_command".into(),
                status: AgentToolResultStatus::Uncertain,
                summary: "Visible terminal command reached uncertain.".into(),
                data: Some(serde_json::json!({"state": "uncertain"})),
                evidence_refs: vec![],
                duration_ms: Some(33000),
            },
        )
        .unwrap();

    // Under observation-only, invalid write_terminal_input must fail immediately with UNKNOWN_EXECUTION_WRITE_BLOCKED.
    let blocked_request = NativeToolRequest {
        step_id: "step-blocked".into(),
        request_id: "request-blocked".into(),
        model_call: ModelToolCall {
            call_id: "call-blocked".into(),
            provider_call_id: None,
            name: "write_terminal_input".into(),
            arguments: serde_json::json!({"text": "q"}),
        },
        ..invalid_request
    };
    let blocked_err = pipeline.prepare_native(&blocked_request).unwrap_err();
    assert_eq!(
        blocked_err,
        super::super::recovery::UNKNOWN_EXECUTION_WRITE_BLOCKED
    );
    pipeline
        .commit_prepare_failure(&blocked_request, &blocked_err)
        .unwrap();
    let blocked_result = sessions
        .all_events("agent")
        .unwrap()
        .into_iter()
        .find_map(|event| match event.payload {
            AgentSessionEventPayload::ToolResult {
                call_id,
                status,
                data,
                ..
            } if call_id == "call-blocked" => Some((status, data)),
            _ => None,
        })
        .unwrap();
    assert_eq!(blocked_result.0, AgentToolResultStatus::Rejected);
    let blocked_data = blocked_result.1.unwrap();
    assert_eq!(blocked_data["code"], "EXECUTION_OUTCOME_UNKNOWN");
    assert_eq!(
        blocked_data["recoveryAction"],
        "useReadOnlyInspectionOrAskUser"
    );
    assert!(blocked_data.get("inputSchema").is_none());
}
