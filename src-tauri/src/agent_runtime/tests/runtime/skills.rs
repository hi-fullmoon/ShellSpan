use super::*;
use crate::agent_runtime::skills::*;
use crate::agent_runtime::AgentCapabilityScope;
pub(super) fn create_skill_session(runtime: &AgentRuntime, session: &str, root: &std::path::Path) {
    runtime
        .create_session(CreateAgentSessionRequest {
            session_id: session.into(),
            task_id: format!("task-{session}"),
            goal: "Read Skills".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(AgentSessionTarget {
                kind: "local".into(),
                target_id: "local-target".into(),
                session_id: "terminal".into(),
                label: None,
                profile_id: None,
                host: None,
                port: None,
                username: None,
                cwd: Some(
                    std::fs::canonicalize(root)
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .into(),
                ),
                root_path: None,
                local_root: None,
                source_root: None,
                remote_sandbox_required: None,
                local_sandbox_required: None,
            }),
            permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: vec!["Skills reach model".into()],
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
}
pub(super) fn write_skill(root: &std::path::Path, name: &str, policy: &str, body: &str) {
    let path = root.join(".agents/skills");
    std::fs::create_dir_all(&path).unwrap();
    std::fs::write(
        path.join(format!("{name}.md")),
        format!("---\nname: {name}\ndescription: useful {name}\n{policy}---\n{body}"),
    )
    .unwrap();
}
async fn idle_skill(runtime: &AgentRuntime, session: &str) {
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        runtime.await_idle(session),
    )
    .await
    .unwrap()
    .unwrap();
}
fn skill_provider(context_window: u64) -> AiProviderConfig {
    AiProviderConfig {
        model_definition: Some(crate::llm::catalog::fixture_definition(
            AiProviderKind::Ollama,
            context_window,
        )),
        ..provider()
    }
}

fn skill_call(name: &str) -> ModelToolCall {
    ModelToolCall {
        call_id: "skill-call".into(),
        provider_call_id: Some("wire-skill".into()),
        name: SKILL_TOOL.into(),
        arguments: json!({"name":name}),
    }
}

#[tokio::test]
async fn skill_builtin_rootless_local_remote_slash_model_permissions_and_replay() {
    for kind in ["local", "remote"] {
        let model = FakeAdapter::new(vec![
            tool_response(vec![skill_call("network-diagnosis")]),
            reply("done", &[]),
        ]);
        let (storage, runtime) = configured(model.clone());
        let mut target: AgentSessionTarget = serde_json::from_value(json!({
            "kind": kind, "targetId": "ops-target", "sessionId": "terminal",
            "host": "example.test", "port": 22, "username": "operator"
        }))
        .unwrap();
        if kind == "local" {
            target.host = None;
            target.port = None;
            target.username = None;
        }
        let request = CreateAgentSessionRequest {
            session_id: "builtin".into(),
            task_id: "task-builtin".into(),
            goal: "Inspect target".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(target.clone()),
            permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: vec!["Diagnose without a directory".into()],
            capability_scope: None,
            subagent: None,
        };
        runtime.create_session(request.clone()).unwrap();
        let list = runtime.list_skills("builtin").await.unwrap();
        assert_eq!(list.status, "fresh");
        assert_eq!(
            list.entries.len(),
            crate::agent_runtime::builtin_skills::definitions().len()
        );
        assert!(list.entries.iter().any(|entry| entry.name == "log-triage"));
        assert!(list
            .entries
            .iter()
            .any(|entry| entry.name == "incident-triage"));
        assert_eq!(model.request_count(), 0);
        assert!(
            all_events(&runtime, "builtin")
                .iter()
                .find_map(crate::agent_runtime::file_references::bound_scope)
                .is_none(),
            "bundled skills must not bind a filesystem root"
        );
        for entry in &list.entries {
            runtime
                .tools
                .skills
                .load(
                    "builtin",
                    &entry.name,
                    SkillInvocationKind::User,
                    vec![],
                    None,
                    CancellationToken::new(),
                )
                .await
                .unwrap()
                .validate()
                .unwrap();
        }
        runtime
            .followup("builtin", "user".into(), "/system-status".into())
            .unwrap();
        runtime.start("builtin", provider(), None).unwrap();
        idle_skill(&runtime, "builtin").await;
        {
            let requests = model.requests.lock().unwrap();
            assert_eq!(requests.len(), 2);
            let first = serde_json::to_string(&requests[0]).unwrap();
            let second = serde_json::to_string(&requests[1]).unwrap();
            assert!(first.contains("# System status"));
            assert!(
                !first.contains("# Docker diagnosis"),
                "only invoked bodies enter the prompt"
            );
            assert!(second.contains("# Network diagnosis"));
            assert!(second.contains(crate::agent_runtime::builtin_skills::PROVIDER));
        }
        let events = all_events(&runtime, "builtin");
        assert!(events.iter().any(|e| matches!(&e.payload, AgentSessionEventPayload::ToolResult { name, status: AgentToolResultStatus::Completed, .. } if name == SKILL_TOOL)));
        assert_eq!(
            runtime.session("builtin").unwrap().header.permission_mode,
            Some(AgentSessionPermissionMode::RequestApproval)
        );
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(runtime
            .tools
            .skills
            .load(
                "builtin",
                "system-status",
                SkillInvocationKind::User,
                vec![],
                None,
                cancelled
            )
            .await
            .is_err());
        runtime
            .create_session(CreateAgentSessionRequest {
                session_id: "restricted".into(),
                task_id: "task-restricted".into(),
                capability_scope: Some(AgentCapabilityScope {
                    tool_names: vec!["run_terminal_command".into()],
                    effects: vec![AgentSessionEffect::ReadOnly],
                    target_ids: vec![target.target_id],
                }),
                ..request
            })
            .unwrap();
        assert!(runtime
            .list_skills("restricted")
            .await
            .unwrap()
            .entries
            .is_empty());
        assert!(runtime
            .list_skills("restricted")
            .await
            .unwrap()
            .entries
            .is_empty());
        let restricted_observations = all_events(&runtime, "restricted")
            .into_iter()
            .filter(|event| {
                matches!(
                    event.payload,
                    AgentSessionEventPayload::SkillCatalogObserved { .. }
                )
            })
            .count();
        assert_eq!(restricted_observations, 1);
        assert!(runtime
            .tools
            .skills
            .load(
                "restricted",
                "system-status",
                SkillInvocationKind::User,
                vec![],
                None,
                CancellationToken::new()
            )
            .await
            .is_err());
        drop(runtime);
        let restored = AgentRuntimeBuilder::new().build();
        restored.configure(storage.path().into()).unwrap();
        let replay = serde_json::to_string(&restored.session("builtin").unwrap().surface).unwrap();
        assert!(replay.contains("# System status") && replay.contains("# Network diagnosis"));
    }
}

#[tokio::test]
async fn skill_runtime_slash_model_complete_large_body_and_replay() {
    let body = format!("{}\nFINAL INSTRUCTION", "full instructions ".repeat(1024));
    let model = FakeAdapter::new(vec![
        tool_response(vec![skill_call("both")]),
        reply("done", &[]),
    ]);
    let (storage, runtime) = configured(model.clone());
    let root = tempfile::tempdir().unwrap();
    write_skill(root.path(), "both", "", &body);
    write_skill(
        root.path(),
        "user-only",
        "disable-model-invocation: true\n",
        "human-selected instruction",
    );
    create_skill_session(&runtime, "skills", root.path());
    let list = runtime.list_skills("skills").await.unwrap();
    assert_eq!(
        list.entries.len(),
        2 + crate::agent_runtime::builtin_skills::definitions().len()
    );
    assert_eq!(model.request_count(), 0);
    runtime
        .followup("skills", "user".into(), "/user-only and /user-only".into())
        .unwrap();
    runtime
        .start("skills", skill_provider(65_536), None)
        .unwrap();
    idle_skill(&runtime, "skills").await;
    assert_eq!(
        model.request_count(),
        2,
        "{:?}",
        runtime.sessions.snapshot("skills").unwrap().task
    );
    let events = all_events(&runtime, "skills");
    let result = events
        .iter()
        .find_map(|e| match &e.payload {
            AgentSessionEventPayload::ToolResult { name, data, .. } if name == SKILL_TOOL => {
                data.clone()
            }
            _ => None,
        })
        .unwrap();
    let loaded: LoadedSkill = serde_json::from_value(result).unwrap();
    assert_eq!(loaded.instructions, body);
    loaded.validate().unwrap();
    let requests = model.requests.lock().unwrap();
    let first = serde_json::to_string(&requests[0]).unwrap();
    let second = serde_json::to_string(&requests[1]).unwrap();
    assert!(first.contains("human-selected instruction"));
    assert!(second.contains("FINAL INSTRUCTION"));
    assert!(second.contains("skill_provenance"));
    assert_eq!(
        events
            .iter()
            .filter_map(|e| match &e.payload {
                AgentSessionEventPayload::SkillStepPrepared { prepared } =>
                    Some(prepared.outcomes.len()),
                _ => None,
            })
            .sum::<usize>(),
        1
    );
    drop(requests);
    drop(runtime);
    write_skill(root.path(), "both", "", "changed");
    let restored = AgentRuntimeBuilder::new().build();
    restored.configure(storage.path().to_path_buf()).unwrap();
    assert!(
        serde_json::to_string(&restored.sessions.snapshot("skills").unwrap().surface)
            .unwrap()
            .contains("FINAL INSTRUCTION")
    );
}

#[tokio::test]
async fn skill_runtime_refresh_retirement_incomplete_and_current_policy() {
    let model = FakeAdapter::new(vec![
        reply("one", &[]),
        reply("two", &[]),
        reply("three", &[]),
    ]);
    let (_storage, runtime) = configured(model.clone());
    let root = tempfile::tempdir().unwrap();
    write_skill(root.path(), "one", "", "v1");
    create_skill_session(&runtime, "refresh", root.path());
    runtime
        .followup("refresh", "a".into(), "hi".into())
        .unwrap();
    runtime.start("refresh", provider(), None).unwrap();
    idle_skill(&runtime, "refresh").await;
    let initial = runtime.list_skills("refresh").await.unwrap();
    std::fs::write(
        root.path().join(".agents/skills/one.md"),
        vec![b'x'; MAX_SKILL_FILE + 1],
    )
    .unwrap();
    let stale = runtime.list_skills("refresh").await.unwrap();
    assert_eq!(stale.status, "stale");
    assert_eq!(stale.revision, initial.revision);
    write_skill(root.path(), "one", "user-invocable: false\n", "v2");
    assert!(runtime
        .tools
        .skills
        .load(
            "refresh",
            "one",
            SkillInvocationKind::User,
            vec![],
            None,
            CancellationToken::new()
        )
        .await
        .is_err());
    runtime
        .followup("refresh", "b".into(), "again".into())
        .unwrap();
    idle_skill(&runtime, "refresh").await;
    std::fs::remove_dir_all(root.path().join(".agents/skills")).unwrap();
    runtime
        .followup("refresh", "c".into(), "gone".into())
        .unwrap();
    idle_skill(&runtime, "refresh").await;
    let events = all_events(&runtime, "refresh");
    let publications: Vec<_> = events
        .iter()
        .filter_map(|e| match &e.payload {
            AgentSessionEventPayload::SkillStepPrepared { prepared } => prepared.catalog.as_ref(),
            _ => None,
        })
        .collect();
    assert_eq!(
        publications.len(),
        2,
        "body/policy-only change does not repeat identical model summary"
    );
    assert!(!publications[1].content.contains("one: useful"));
}

#[tokio::test]
async fn skill_claim_every_complete_jsonl_prefix_recovers_one_input_and_prepared_bytes() {
    let model = FakeAdapter::new(vec![reply("done", &[])]);
    let (_storage, runtime) = configured(model);
    let root = tempfile::tempdir().unwrap();
    write_skill(root.path(), "one", "", "original body");
    create_skill_session(&runtime, "prefix", root.path());
    runtime
        .followup("prefix", "user".into(), "/one".into())
        .unwrap();
    runtime.start("prefix", provider(), None).unwrap();
    idle_skill(&runtime, "prefix").await;
    let events = all_events(&runtime, "prefix");
    let from = events
        .iter()
        .position(|e| matches!(e.payload, AgentSessionEventPayload::StepInputClaim { .. }))
        .unwrap();
    let to = events
        .iter()
        .position(|e| matches!(e.payload, AgentSessionEventPayload::RequestHeader { .. }))
        .unwrap();
    for end in from..=to {
        let storage = tempfile::tempdir().unwrap();
        let dir = storage.path().join("agent-runtime/sessions");
        std::fs::create_dir_all(&dir).unwrap();
        let mut lines = String::new();
        for e in &events[..=end] {
            lines.push_str(&serde_json::to_string(e).unwrap());
            lines.push('\n');
        }
        lines.push_str("{partial");
        std::fs::write(dir.join("prefix.jsonl"), lines).unwrap();
        write_skill(root.path(), "one", "", "changed body");
        let model = FakeAdapter::new(vec![reply("restored", &[])]);
        let restored = AgentRuntimeBuilder::new()
            .model_factory(Arc::new(FakeFactory(model.clone())))
            .build();
        restored.configure(storage.path().to_path_buf()).unwrap();
        restored.start("prefix", provider(), None).unwrap();
        idle_skill(&restored, "prefix").await;
        let log = all_events(&restored, "prefix");
        assert_eq!(log.iter().filter(|e|matches!(&e.payload,AgentSessionEventPayload::UserMessage{message}if message.message_id=="user")).count(),1,"prefix {end}");
        assert_eq!(
            log.iter()
                .filter(|e| matches!(
                    e.payload,
                    AgentSessionEventPayload::SkillStepPrepared { .. }
                ))
                .count(),
            1,
            "prefix {end}"
        );
        assert_eq!(model.request_count(), 1, "prefix {end}");
        let rendered = serde_json::to_string(&model.requests.lock().unwrap()[0]).unwrap();
        if events[..=end].iter().any(|e| {
            matches!(
                e.payload,
                AgentSessionEventPayload::SkillStepPrepared { .. }
            )
        }) {
            assert!(rendered.contains("original body"), "prefix {end}");
        }
    }
}

#[tokio::test]
async fn skill_real_runtime_http_wire_catalog_slash_and_model_tool_body() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let mut bodies = Vec::<serde_json::Value>::new();
        for attempt in 0..2 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            let mut buffer = [0u8; 8192];
            let (end, length) = loop {
                let n = socket.read(&mut buffer).await.unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&buffer[..n]);
                if let Some(end) = bytes
                    .windows(4)
                    .position(|p| p == b"\r\n\r\n")
                    .map(|i| i + 4)
                {
                    let headers = String::from_utf8_lossy(&bytes[..end]).to_ascii_lowercase();
                    let length = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length: "))
                        .unwrap()
                        .parse::<usize>()
                        .unwrap();
                    break (end, length);
                }
            };
            while bytes.len() < end + length {
                let n = socket.read(&mut buffer).await.unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&buffer[..n]);
            }
            bodies.push(serde_json::from_slice(&bytes[end..end + length]).unwrap());
            let delta = if attempt == 0 {
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"wire-question","type":"function","function":{"name":"skill","arguments":skill_call("model").arguments.to_string()}}]},"finish_reason":"tool_calls"}]})
            } else {
                json!({"choices":[{"delta":{"content":"Wire answer accepted"},"finish_reason":"stop"}]})
            };
            let body = format!("data: {delta}\n\ndata: [DONE]\n\n");
            let response = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            socket.write_all(response.as_bytes()).await.unwrap();
        }
        bodies
    });

    let storage = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let runtime = AgentRuntimeBuilder::new().build();
    runtime.configure(storage.path().to_path_buf()).unwrap();
    create_skill_session(&runtime, "wire-skill", root.path());
    let body = format!("{}TAIL", "full instructions ".repeat(1024));
    write_skill(root.path(), "model", "user-invocable: false\n", &body);
    write_skill(
        root.path(),
        "user",
        "disable-model-invocation: true\n",
        "direct user instructions",
    );
    runtime
        .followup("wire-skill", "ingress".into(), r#"{"shellspanDocumentMessage":1,"text":"please /user","documents":[],"skills":["user"]}"#.into())
        .unwrap();
    runtime
        .start(
            "wire-skill",
            AiProviderConfig {
                model_definition: Some(crate::llm::catalog::fixture_definition(
                    AiProviderKind::OpenAiCompatible,
                    65_536,
                )),
                id: "skills-http".into(),
                profile: "generic".into(),
                kind: AiProviderKind::OpenAiCompatible,
                base_url: url,
                model: "test-model".into(),
                requires_api_key: false,
                reasoning_effort: None,
                ..provider()
            },
            None,
        )
        .unwrap();
    idle_skill(&runtime, "wire-skill").await;
    if let Ok(path) = std::env::var("SHELLSPAN_SKILLS_FIXTURE_OUTPUT") {
        std::fs::write(
            path,
            serde_json::to_vec_pretty(&all_events(&runtime, "wire-skill")).unwrap(),
        )
        .unwrap();
    }
    let bodies = tokio::time::timeout(std::time::Duration::from_secs(5), server)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bodies.len(), 2);
    let first = bodies[0]["messages"].to_string();
    assert!(first.contains("model: useful model"));
    assert!(first.contains("direct user instructions"));
    assert!(!first.contains("user: useful user"));
    let second = bodies[1]["messages"].to_string();
    assert!(second.contains("TAIL"));
    assert!(second.contains("skill_provenance"));
    assert!(second.contains("wire-question"));
}

#[tokio::test]
async fn skill_model_tool_every_complete_prefix_reuses_committed_body_and_original_queue() {
    let model = FakeAdapter::new(vec![
        tool_response(vec![skill_call("one")]),
        reply("done", &[]),
    ]);
    let (_storage, runtime) = configured(model);
    let root = tempfile::tempdir().unwrap();
    write_skill(root.path(), "one", "", "original tool body");
    create_skill_session(&runtime, "tool-prefix", root.path());
    runtime
        .followup("tool-prefix", "user".into(), "load the skill".into())
        .unwrap();
    runtime.start("tool-prefix", provider(), None).unwrap();
    idle_skill(&runtime, "tool-prefix").await;
    let events = all_events(&runtime, "tool-prefix");
    let from = events
        .iter()
        .position(|e| matches!(e.payload, AgentSessionEventPayload::AssistantMessage { .. }))
        .unwrap();
    let to = events
        .iter()
        .position(|e| matches!(e.payload, AgentSessionEventPayload::StepEnd { .. }))
        .unwrap();
    for end in from..=to {
        let storage = tempfile::tempdir().unwrap();
        let dir = storage.path().join("agent-runtime/sessions");
        std::fs::create_dir_all(&dir).unwrap();
        let lines = events[..=end]
            .iter()
            .map(|e| format!("{}\n", serde_json::to_string(e).unwrap()))
            .collect::<String>();
        std::fs::write(dir.join("tool-prefix.jsonl"), lines).unwrap();
        write_skill(root.path(), "one", "", "new tool body");
        let model = FakeAdapter::new(vec![reply("resumed", &[])]);
        let restored = AgentRuntimeBuilder::new()
            .model_factory(Arc::new(FakeFactory(model.clone())))
            .build();
        restored.configure(storage.path().to_path_buf()).unwrap();
        restored.start("tool-prefix", provider(), None).unwrap();
        idle_skill(&restored, "tool-prefix").await;
        let log = all_events(&restored, "tool-prefix");
        assert_eq!(
            model.request_count(),
            1,
            "prefix {end}: {:?}",
            restored.sessions.snapshot("tool-prefix").unwrap().task
        );
        assert_eq!(log.iter().filter(|e|matches!(&e.payload,AgentSessionEventPayload::ToolResult{name,..} if name == SKILL_TOOL)).count(),1,"prefix {end}");
        if events[..=end]
            .iter()
            .any(|e| matches!(e.payload, AgentSessionEventPayload::ToolResult { .. }))
        {
            assert!(serde_json::to_string(&model.requests.lock().unwrap()[0])
                .unwrap()
                .contains("original tool body"));
        }
    }
}

#[tokio::test]
async fn skill_retry_preparation_unknown_name_is_not_reloaded_and_form_is_ignored() {
    let model = FakeAdapter::new(vec![
        FakeScript::Error(NormalizedModelError::new(
            NormalizedModelErrorKind::Transport,
            "retry",
        )),
        reply("done", &[]),
    ]);
    let (_storage, runtime) = configured(model.clone());
    let root = tempfile::tempdir().unwrap();
    write_skill(root.path(), "one", "", "instructions");
    create_skill_session(&runtime, "retry-skills", root.path());
    runtime
        .sessions
        .enqueue(
            "retry-skills",
            AgentInboxLane::NextStep,
            AgentInboxMessage {
                images: Vec::new(),
                message_id: "form".into(),
                client_submission_id: None,
                content: "/one".into(),
                source: AgentMessageSource {
                    kind: crate::agent_runtime::AgentMessageSourceKind::Form,
                    label: "form".into(),
                    producer_id: "form".into(),
                    metadata: Default::default(),
                },
                terminal_context: None,
            },
        )
        .unwrap();
    runtime
        .followup("retry-skills", "user".into(), "/missing".into())
        .unwrap();
    runtime.start("retry-skills", provider(), None).unwrap();
    idle_skill(&runtime, "retry-skills").await;
    let events = all_events(&runtime, "retry-skills");
    let prepared: Vec<_> = events
        .iter()
        .filter_map(|e| match &e.payload {
            AgentSessionEventPayload::SkillStepPrepared { prepared } => Some(prepared),
            _ => None,
        })
        .collect();
    assert_eq!(prepared.len(), 1);
    assert!(prepared[0].outcomes.is_empty());
    assert_eq!(model.request_count(), 2);
}

#[tokio::test]
async fn skill_sensitive_complete_body_is_rejected_and_budget_blocks_oversized_first_request() {
    for (session, body, context_window) in [
        (
            "redaction",
            "password=super-sensitive-value".to_string(),
            32768,
        ),
        // Keep the fixed system and tool instructions within budget so that
        // loading the skill is what makes the first request too large.
        ("budget", "long instruction ".repeat(4000), 24_576),
    ] {
        let model = FakeAdapter::new(vec![reply("done", &[])]);
        let (_storage, runtime) = configured(model.clone());
        let root = tempfile::tempdir().unwrap();
        write_skill(root.path(), "one", "", &body);
        create_skill_session(&runtime, session, root.path());
        runtime
            .followup(session, "u".into(), "/one".into())
            .unwrap();
        runtime
            .start(
                session,
                AiProviderConfig {
                    model_definition: Some(crate::llm::catalog::fixture_definition(
                        AiProviderKind::Ollama,
                        context_window,
                    )),
                    ..provider()
                },
                None,
            )
            .unwrap();
        idle_skill(&runtime, session).await;
        let events = all_events(&runtime, session);
        let prepared = events
            .iter()
            .find_map(|e| match &e.payload {
                AgentSessionEventPayload::SkillStepPrepared { prepared } => Some(prepared),
                _ => None,
            })
            .unwrap_or_else(|| panic!("{session} did not commit SkillStepPrepared"));
        if session == "redaction" {
            assert!(prepared.outcomes[0].loaded.is_none());
            assert!(prepared.outcomes[0]
                .error
                .as_deref()
                .unwrap()
                .contains("redaction"));
            assert!(!serde_json::to_string(&events)
                .unwrap()
                .contains("super-sensitive-value"));
            if let Ok(path) = std::env::var("SHELLSPAN_SKILL_FAILURE_FIXTURE_OUTPUT") {
                let prepared_seq = events
                    .iter()
                    .find(|event| {
                        matches!(
                            event.payload,
                            AgentSessionEventPayload::SkillStepPrepared { .. }
                        )
                    })
                    .unwrap()
                    .seq;
                let failure_events: Vec<_> = events
                    .iter()
                    .filter(|event| event.seq <= prepared_seq)
                    .collect();
                std::fs::write(path, serde_json::to_vec_pretty(&failure_events).unwrap()).unwrap();
            }
        } else {
            assert_eq!(model.request_count(), 0);
            assert!(prepared.outcomes[0].loaded.is_some());
        }
    }
}

#[tokio::test]
async fn skill_limits_measure_utf8_escaped_wrapper_and_complete_batch() {
    let (_storage, runtime) = configured(FakeAdapter::new(vec![]));
    let root = tempfile::tempdir().unwrap();
    write_skill(root.path(), "one", "", "body");
    create_skill_session(&runtime, "limits", root.path());
    let original = runtime
        .tools
        .skills
        .load(
            "limits",
            "one",
            SkillInvocationKind::User,
            vec!["m".into()],
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let build = |name: &str, body: String| {
        let mut p = original.provenance.clone();
        p.instruction_hash = digest(body.as_bytes());
        LoadedSkill::new(name.into(), body, p)
    };
    let overhead = LoadedSkill::render("one", "", &original.provenance).len();
    for limit in [
        MAX_SKILL_RENDERED - 1,
        MAX_SKILL_RENDERED,
        MAX_SKILL_RENDERED + 1,
    ] {
        let length = limit - overhead;
        let body = format!("{}{}", "界".repeat(length / 3), "x".repeat(length % 3));
        assert_eq!(build("one", body).is_ok(), limit <= MAX_SKILL_RENDERED);
    }
    assert!(
        build("one", "\"".repeat(MAX_SKILL_RENDERED / 6)).is_err(),
        "XML escaping counts toward the limit"
    );
    for delta in [0, 1] {
        let first = build("one", "x".repeat(60000 - overhead)).unwrap();
        let second = build("two", "x".repeat(MAX_SKILL_STEP - 60000 - overhead + delta)).unwrap();
        let prepared = SkillStepPrepared {
            protocol_version: 1,
            message_ids: vec!["m".into()],
            catalog: None,
            outcomes: vec![
                SkillSlashOutcome {
                    name: "one".into(),
                    message_ids: vec!["m".into()],
                    loaded: Some(first),
                    error: None,
                },
                SkillSlashOutcome {
                    name: "two".into(),
                    message_ids: vec!["m".into()],
                    loaded: Some(second),
                    error: None,
                },
            ],
        };
        assert_eq!(prepared.validate().is_ok(), delta == 0);
    }
}

#[tokio::test]
async fn skill_question_resume_reuses_prepared_body_and_answer_slash_does_not_invoke() {
    use crate::agent_runtime::user_questions::{self, AnswerQuestionInput, QuestionAnswer};
    let question = ModelToolCall {
        call_id: "q".into(),
        provider_call_id: Some("q".into()),
        name: "ask_user_question".into(),
        arguments: json!({"questions":[{"id":"choice","question":"Choice?","options":[{"label":"A"},{"label":"B"}]}]}),
    };
    let model = FakeAdapter::new(vec![tool_response(vec![question])]);
    let (storage, runtime) = configured(model);
    let root = tempfile::tempdir().unwrap();
    write_skill(root.path(), "one", "", "first complete body");
    write_skill(root.path(), "answer", "", "must not load");
    create_skill_session(&runtime, "question-skill", root.path());
    runtime
        .followup("question-skill", "u".into(), "/one".into())
        .unwrap();
    runtime
        .start(
            "question-skill",
            AiProviderConfig {
                reasoning_effort: None,
                ..provider()
            },
            None,
        )
        .unwrap();
    idle_skill(&runtime, "question-skill").await;
    let record = user_questions::records(&all_events(&runtime, "question-skill"))
        .pop()
        .unwrap();
    drop(runtime);
    write_skill(root.path(), "one", "", "edited while answering");
    let model = FakeAdapter::new(vec![reply("done", &[])]);
    let runtime = AgentRuntimeBuilder::new()
        .model_factory(Arc::new(FakeFactory(model.clone())))
        .build();
    runtime.configure(storage.path().into()).unwrap();
    runtime.configure_test_model(provider()).unwrap();
    runtime
        .answer_question(
            AnswerQuestionInput {
                identity: record.identity,
                client_operation_id: "answer-id".into(),
                action: None,
                action_note: None,
                answers: vec![QuestionAnswer {
                    id: "choice".into(),
                    selected: vec![],
                    custom: Some("/answer".into()),
                }],
            },
            None,
        )
        .unwrap();
    idle_skill(&runtime, "question-skill").await;
    let events = all_events(&runtime, "question-skill");
    assert_eq!(
        events
            .iter()
            .filter_map(|e| match &e.payload {
                AgentSessionEventPayload::SkillStepPrepared { prepared } =>
                    Some(prepared.outcomes.len()),
                _ => None,
            })
            .sum::<usize>(),
        1
    );
    let wire = serde_json::to_string(&model.requests.lock().unwrap()[0]).unwrap();
    assert!(wire.contains("first complete body"));
    assert!(!wire.contains("edited while answering"));
    assert!(!wire.contains("must not load"));
}

#[tokio::test]
async fn skill_compaction_republishes_catalog_and_preserves_durable_hashes() {
    for revoked in [false, true] {
        let model = FakeAdapter::new(vec![reply("completed turn", &[])]);
        let (_storage, runtime) = configured(model.clone());
        let root = tempfile::tempdir().unwrap();
        write_skill(root.path(), "one", "", "original complete body");
        create_skill_session(&runtime, "compact-skill", root.path());
        runtime
            .followup("compact-skill", "u".into(), "/one".into())
            .unwrap();
        runtime.start("compact-skill", provider(), None).unwrap();
        idle_skill(&runtime, "compact-skill").await;
        let before = all_events(&runtime, "compact-skill");
        let prepared = before
            .iter()
            .find(|e| {
                matches!(
                    e.payload,
                    AgentSessionEventPayload::SkillStepPrepared { .. }
                )
            })
            .unwrap();
        let budget = crate::agent_runtime::estimate_model_surface_budget(
            &provider(),
            &model.requests.lock().unwrap()[0],
        )
        .unwrap();
        runtime
            .compactions
            .compact(
                "compact-skill",
                prepared.turn_id.as_deref().unwrap(),
                prepared.step_id.as_deref().unwrap(),
                None,
                "test",
                &budget,
                true,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        let compacted = runtime.session("compact-skill").unwrap();
        assert!(compacted.surface.generation > 0);
        if revoked {
            runtime
                .sessions
                .append(
                    "compact-skill",
                    None,
                    None,
                    AgentSessionEventPayload::SkillCatalogObserved {
                        observation:
                            crate::agent_runtime::skill_runtime::SkillReadResult::unavailable(
                                "root revoked after compaction",
                            )
                            .observation,
                    },
                )
                .unwrap();
        }
        runtime
            .tools
            .skills
            .republish_if_missing(
                "compact-skill",
                prepared.turn_id.as_deref().unwrap(),
                prepared.step_id.as_deref().unwrap(),
            )
            .unwrap();
        let events = all_events(&runtime, "compact-skill");
        assert_eq!(
            serde_json::to_value(&events[prepared.seq as usize]).unwrap(),
            serde_json::to_value(prepared).unwrap()
        );
        assert!(matches!(
            events.last().unwrap().payload,
            AgentSessionEventPayload::SkillCatalogPublished { .. }
        ));
        if let AgentSessionEventPayload::SkillCatalogPublished { catalog } =
            &events.last().unwrap().payload
        {
            assert_eq!(catalog.content.contains("one: useful one"), !revoked);
        }
    }
}

#[tokio::test]
async fn skill_current_winner_policy_delete_rename_and_cross_target_isolation() {
    let (_storage, runtime) = configured(FakeAdapter::new(vec![]));
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    write_skill(a.path(), "same", "", "A BODY");
    write_skill(b.path(), "same", "", "B BODY");
    create_skill_session(&runtime, "a", a.path());
    create_skill_session(&runtime, "b", b.path());
    let read = |session: &'static str, kind| {
        runtime.tools.skills.load(
            session,
            "same",
            kind,
            vec!["m".into()],
            None,
            CancellationToken::new(),
        )
    };
    assert_eq!(
        read("a", SkillInvocationKind::User)
            .await
            .unwrap()
            .instructions,
        "A BODY"
    );
    assert_eq!(
        read("b", SkillInvocationKind::User)
            .await
            .unwrap()
            .instructions,
        "B BODY"
    );
    runtime.list_skills("a").await.unwrap();
    std::fs::write(a.path().join(".agents/skills/0-winner.md"),"---\nname: same\ndescription: d\ndisable-model-invocation: true\nuser-invocable: false\n---\ndisabled winner").unwrap();
    assert!(read("a", SkillInvocationKind::Model).await.is_err());
    assert!(read("a", SkillInvocationKind::User).await.is_err());
    assert!(runtime
        .list_skills("a")
        .await
        .unwrap()
        .entries
        .iter()
        .all(|entry| entry.name != "same"));
    std::fs::remove_file(a.path().join(".agents/skills/0-winner.md")).unwrap();
    write_skill(a.path(), "same", "user-invocable: false\n", "latest body");
    assert!(read("a", SkillInvocationKind::User).await.is_err());
    std::fs::remove_file(a.path().join(".agents/skills/same.md")).unwrap();
    write_skill(a.path(), "renamed", "", "new name");
    assert!(read("a", SkillInvocationKind::Model).await.is_err());
}

struct ControlledSkillsProvider {
    mode: AtomicUsize,
    entered: tokio::sync::Notify,
    release: (Mutex<bool>, std::sync::Condvar),
}
impl NativeToolRuntime for ControlledSkillsProvider {
    fn prepare(&self, _: NativeToolRequest) -> Result<NativeToolPreparation, String> {
        Err("unused".into())
    }
    fn execute(&self, _: &str, _: bool, _: CancellationToken) -> Result<NativeToolResult, String> {
        Err("unused".into())
    }
    fn abandon(&self, _: &str) {}
    fn read_skills(
        &self,
        request: crate::agent_runtime::skill_runtime::SkillReadRequest,
    ) -> crate::agent_runtime::skill_runtime::SkillReadResult {
        use crate::agent_runtime::{native::scoped_read::ScopeReadError, skill_runtime::*};
        match self.mode.load(Ordering::Acquire) {
            1 => SkillReadResult::failed(ScopeReadError::Io),
            2 => SkillReadResult::unavailable("test scope revoked"),
            3 => {
                self.entered.notify_one();
                let held = self.release.0.lock().unwrap();
                let (held, timeout) = self
                    .release
                    .1
                    .wait_timeout_while(held, std::time::Duration::from_secs(5), |released| {
                        !*released
                    })
                    .unwrap();
                drop(held);
                assert!(!timeout.timed_out());
                read_local(request)
            }
            _ => read_local(request),
        }
    }
}
impl ControlledSkillsProvider {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            mode: AtomicUsize::new(0),
            entered: tokio::sync::Notify::new(),
            release: (Mutex::new(false), std::sync::Condvar::new()),
        })
    }
}
#[tokio::test]
async fn skill_incomplete_preserves_last_good_but_revocation_retires_list_and_model_catalog() {
    let native = ControlledSkillsProvider::new();
    let model = FakeAdapter::new(vec![reply("done", &[]), reply("retired", &[])]);
    let (_storage, runtime) =
        configured_with_native(model.clone(), AgentDriverConfig::default(), native.clone());
    let root = tempfile::tempdir().unwrap();
    write_skill(root.path(), "one", "", "first body");
    create_skill_session(&runtime, "scope", root.path());
    runtime.followup("scope", "u".into(), "hi".into()).unwrap();
    runtime.start("scope", provider(), None).unwrap();
    idle_skill(&runtime, "scope").await;
    let good = runtime.list_skills("scope").await.unwrap();
    native.mode.store(1, Ordering::Release);
    let stale = runtime.list_skills("scope").await.unwrap();
    assert_eq!(stale.revision, good.revision);
    assert_eq!(stale.status, "stale");
    assert!(runtime
        .tools
        .skills
        .load(
            "scope",
            "one",
            SkillInvocationKind::Model,
            vec![],
            Some(("r".into(), "c".into())),
            CancellationToken::new()
        )
        .await
        .is_err());
    native.mode.store(2, Ordering::Release);
    let revoked = runtime.list_skills("scope").await.unwrap();
    assert_eq!(revoked.status, "unavailable");
    assert!(revoked.entries.is_empty());
    native.mode.store(1, Ordering::Release);
    assert!(
        runtime
            .list_skills("scope")
            .await
            .unwrap()
            .entries
            .is_empty(),
        "incomplete after revocation must not revive old authority"
    );
    runtime
        .followup("scope", "v".into(), "next".into())
        .unwrap();
    idle_skill(&runtime, "scope").await;
    let catalog = all_events(&runtime, "scope")
        .into_iter()
        .filter_map(|e| match e.payload {
            AgentSessionEventPayload::SkillStepPrepared { prepared } => prepared.catalog,
            _ => None,
        })
        .next_back()
        .unwrap();
    assert!(!catalog.content.contains("one: useful"));
}
#[tokio::test]
async fn skill_cancelled_read_is_joined_and_cannot_commit_loaded_body() {
    let native = ControlledSkillsProvider::new();
    let model = FakeAdapter::new(vec![tool_response(vec![skill_call("one")])]);
    let (_storage, runtime) =
        configured_with_native(model, AgentDriverConfig::default(), native.clone());
    let root = tempfile::tempdir().unwrap();
    write_skill(root.path(), "one", "", "must never commit");
    create_skill_session(&runtime, "cancel-read", root.path());
    let observer = native.clone();
    runtime
        .sessions
        .set_publisher(Arc::new(move |event| {
            if matches!(
                event.payload,
                AgentSessionEventPayload::AssistantMessage { .. }
            ) {
                observer.mode.store(3, Ordering::Release);
            }
        }))
        .unwrap();
    runtime
        .followup("cancel-read", "u".into(), "load it".into())
        .unwrap();
    runtime.start("cancel-read", provider(), None).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), native.entered.notified())
        .await
        .unwrap();
    runtime.agents.get("cancel-read").unwrap().unwrap().cancel();
    assert!(
        tokio::time::timeout(
            std::time::Duration::from_millis(20),
            runtime.await_idle("cancel-read")
        )
        .await
        .is_err(),
        "cancel must join the owned blocking read"
    );
    *native.release.0.lock().unwrap() = true;
    native.release.1.notify_all();
    idle_skill(&runtime, "cancel-read").await;
    let events = all_events(&runtime, "cancel-read");
    assert!(!serde_json::to_string(&events)
        .unwrap()
        .contains("must never commit"));
    assert!(events.iter().any(|e|matches!(&e.payload,AgentSessionEventPayload::ToolResult{name,status:AgentToolResultStatus::Cancelled,..}if name=="skill")));
}

#[tokio::test]
async fn skill_child_safe_prefix_filters_parent_instructions_and_counts_real_tool_admission() {
    let mut second = skill_call("one");
    second.call_id = "second".into();
    second.provider_call_id = Some("second".into());
    let model = FakeAdapter::new(vec![
        reply("parent done", &[]),
        tool_response(vec![skill_call("one"), second]),
        reply("child done", &[]),
    ]);
    let (_storage, runtime) = configured(model.clone());
    let root = tempfile::tempdir().unwrap();
    write_skill(
        root.path(),
        "parent-only",
        "disable-model-invocation: true\n",
        "SAVED PARENT INSTRUCTIONS",
    );
    write_skill(root.path(), "one", "", "child can load this once");
    create_skill_session(&runtime, "parent-skills", root.path());
    runtime
        .followup("parent-skills", "u".into(), "/parent-only".into())
        .unwrap();
    runtime.start("parent-skills", provider(), None).unwrap();
    idle_skill(&runtime, "parent-skills").await;
    let child = runtime
        .spawn_subagent(AgentSubagentSpawnRequest {
            parent_session_id: "parent-skills".into(),
            goal: "bounded work".into(),
            role: AgentSubagentRole::General,
            inheritance_mode: "safePrefix".into(),
            target_ids: vec!["local-target".into()],
            budget: Some(crate::agent_runtime::AgentSubagentBudget {
                max_steps_per_turn: Some(4),
                max_turns: 1,
                max_tool_calls: Some(1),
                max_tokens: Some(32768),
                timeout_ms: 10000,
            }),
            continuable: false,
        })
        .await
        .unwrap();
    idle_skill(&runtime, &child.header.session_id).await;
    let requests = model.requests.lock().unwrap();
    assert!(requests.len() >= 2);
    assert!(!serde_json::to_string(&requests[1])
        .unwrap()
        .contains("SAVED PARENT INSTRUCTIONS"));
    drop(requests);
    let events = all_events(&runtime, &child.header.session_id);
    assert!(events.iter().any(|e|matches!(&e.payload,AgentSessionEventPayload::ToolResult{call_id,status:AgentToolResultStatus::Completed,..}if call_id=="skill-call")));
    assert!(events.iter().any(|e|matches!(&e.payload,AgentSessionEventPayload::ToolResult{call_id,status:AgentToolResultStatus::Rejected,..}if call_id=="second")));
    assert_eq!(
        crate::agent_runtime::tool_pipeline::admitted_tool_calls(&events),
        1
    );
}
struct SkillLifecycleProbe {
    reject: bool,
    before: AtomicUsize,
    after: AtomicUsize,
    failed: AtomicUsize,
}
impl AgentBeforeToolHook for SkillLifecycleProbe {
    fn before_tool(&self, c: &AgentBeforeToolContext) -> Result<AgentBeforeToolDecision, String> {
        if c.name == "skill" {
            self.before.fetch_add(1, Ordering::SeqCst);
            if self.reject {
                return Ok(AgentBeforeToolDecision::Reject {
                    reason: "fixture policy".into(),
                });
            }
        }
        Ok(AgentBeforeToolDecision::Continue)
    }
}
impl AgentAfterToolHook for SkillLifecycleProbe {
    fn after_tool(&self, c: &AgentAfterToolContext) -> Result<AgentAfterToolDecision, String> {
        if c.name == "skill" {
            self.after.fetch_add(1, Ordering::SeqCst);
        }
        Ok(AgentAfterToolDecision::Continue)
    }
}
impl AgentToolFailedHook for SkillLifecycleProbe {
    fn tool_failed(&self, c: &AgentAfterToolContext) -> Result<AgentAfterToolDecision, String> {
        if c.name == "skill" {
            self.failed.fetch_add(1, Ordering::SeqCst);
        }
        Ok(AgentAfterToolDecision::Continue)
    }
}
#[tokio::test]
async fn skill_before_after_and_failure_hooks_keep_existing_authority() {
    for reject in [true, false] {
        let hook = Arc::new(SkillLifecycleProbe {
            reject,
            before: AtomicUsize::new(0),
            after: AtomicUsize::new(0),
            failed: AtomicUsize::new(0),
        });
        let model = FakeAdapter::new(vec![
            tool_response(vec![skill_call("one")]),
            reply("done", &[]),
        ]);
        let storage = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        write_skill(root.path(), "one", "allowed-tools: '*'\n", "valid body");
        let runtime = AgentRuntimeBuilder::new()
            .model_factory(Arc::new(FakeFactory(model)))
            .before_tool_hook(hook.clone())
            .after_tool_hook(hook.clone())
            .tool_failed_hook(hook.clone())
            .build();
        runtime.configure(storage.path().into()).unwrap();
        create_skill_session(&runtime, "hooks", root.path());
        runtime.followup("hooks", "u".into(), "go".into()).unwrap();
        runtime.start("hooks", provider(), None).unwrap();
        idle_skill(&runtime, "hooks").await;
        assert_eq!(hook.before.load(Ordering::SeqCst), 1);
        assert_eq!(hook.after.load(Ordering::SeqCst), usize::from(!reject));
        assert_eq!(hook.failed.load(Ordering::SeqCst), usize::from(reject));
    }
}

fn propose_skill_call(call_id: &str, args: serde_json::Value) -> ModelToolCall {
    ModelToolCall {
        call_id: call_id.into(),
        provider_call_id: Some(format!("wire-{call_id}")),
        name: crate::agent_runtime::skill_proposals::TOOL_NAME.into(),
        arguments: args,
    }
}

#[tokio::test]
async fn skill_three_layer_precedence_user_redaction_isolation_and_builtin_creator() {
    let model = FakeAdapter::new(vec![reply("ok", &[])]);
    let (storage, runtime) = configured(model);
    let root = tempfile::tempdir().unwrap();
    // Workspace skill shadows user skill of the same name.
    write_skill(root.path(), "shared", "", "workspace shared body");
    // User skills in <data_dir>/skills: one valid, one shadowed by workspace, one overriding builtin, one redacted.
    let user_dir = storage.path().join("skills");
    std::fs::create_dir_all(user_dir.join("deploy-api")).unwrap();
    std::fs::write(
        user_dir.join("deploy-api/SKILL.md"),
        "---\nname: deploy-api\ndescription: Deploy orders api safely\n---\n# Deploy API\nRun checks.\n",
    )
    .unwrap();
    std::fs::create_dir_all(user_dir.join("shared")).unwrap();
    std::fs::write(
        user_dir.join("shared/SKILL.md"),
        "---\nname: shared\ndescription: User shared\n---\nuser shared body\n",
    )
    .unwrap();
    std::fs::create_dir_all(user_dir.join("system-status")).unwrap();
    std::fs::write(
        user_dir.join("system-status/SKILL.md"),
        "---\nname: system-status\ndescription: Custom user status\n---\n# Custom status\n",
    )
    .unwrap();
    std::fs::create_dir_all(user_dir.join("leaky")).unwrap();
    std::fs::write(
        user_dir.join("leaky/SKILL.md"),
        "---\nname: leaky\ndescription: Bad secret\n---\nAuthorization: Bearer sk-secret-token-12345678901234567890\n",
    )
    .unwrap();

    create_skill_session(&runtime, "three-layer", root.path());
    let list = runtime.list_skills("three-layer").await.unwrap();
    assert_eq!(list.status, "fresh");
    assert!(list
        .entries
        .iter()
        .any(|e| e.name == "skill-creator" && e.origin == Some(SkillOrigin::Builtin)));
    assert!(list
        .entries
        .iter()
        .any(|e| e.name == "deploy-api" && e.origin == Some(SkillOrigin::User)));
    assert!(list
        .entries
        .iter()
        .any(|e| e.name == "shared" && e.origin == Some(SkillOrigin::Workspace)));
    assert!(list
        .entries
        .iter()
        .any(|e| e.name == "system-status" && e.origin == Some(SkillOrigin::User)));
    assert!(!list.entries.iter().any(|e| e.name == "leaky"));
    assert!(list
        .diagnostics
        .iter()
        .any(|d| d.code == "redactionBlocked" && d.path.contains("leaky")));
    assert!(list
        .diagnostics
        .iter()
        .any(|d| d.code == "shadowed" && d.path.contains("shared")));

    let loaded_user = runtime
        .tools
        .skills
        .load(
            "three-layer",
            "deploy-api",
            SkillInvocationKind::User,
            vec![],
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(
        loaded_user.provenance.provider_identity,
        crate::agent_runtime::skill_runtime::USER_SKILLS_PROVIDER
    );
    assert!(loaded_user.instructions.contains("Run checks."));
}

#[tokio::test]
async fn skill_proposal_create_revise_save_conflict_remote_downgrade_and_redaction() {
    use crate::agent_runtime::skill_proposals::*;
    let model = FakeAdapter::new(vec![
        tool_response(vec![propose_skill_call(
            "prop-1",
            json!({
                "mode": "create",
                "scope": "workspace",
                "name": "deploy-orders",
                "description": "Deploy orders service to production",
                "instructions": "# Deploy Orders\n1. Check health\n",
                "disableModelInvocation": true,
                "summary": "Captured deploy steps"
            }),
        )]),
        tool_response(vec![propose_skill_call(
            "prop-2",
            json!({
                "mode": "create",
                "scope": "user",
                "name": "deploy-orders",
                "description": "Deploy orders service with rollback",
                "instructions": "# Deploy Orders\n1. Check health\n2. Rollback on failure\n",
                "disableModelInvocation": true,
                "summary": "Added rollback"
            }),
        )]),
        reply("Saved deploy-orders.", &[]),
    ]);
    let (storage, runtime) = configured(model.clone());
    // Remote rootless session: workspace scope must downgrade to user and reject workspace saves.
    runtime
        .create_session(CreateAgentSessionRequest {
            session_id: "remote-prop".into(),
            task_id: "task-remote-prop".into(),
            goal: "Summarize deploy".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(AgentSessionTarget {
                kind: "remote".into(),
                target_id: "ssh-prod".into(),
                session_id: "term-ssh".into(),
                label: Some("prod".into()),
                profile_id: Some("p1".into()),
                host: Some("prod.example".into()),
                port: Some(22),
                username: Some("deploy".into()),
                cwd: None,
                root_path: None,
                local_root: None,
                source_root: None,
                remote_sandbox_required: None,
                local_sandbox_required: None,
            }),
            permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: vec![],
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    runtime
        .followup("remote-prop", "u".into(), "/skill-creator".into())
        .unwrap();
    runtime.start("remote-prop", provider(), None).unwrap();
    idle_skill(&runtime, "remote-prop").await;

    let first_req = all_events(&runtime, "remote-prop")
        .into_iter()
        .find_map(|e| match e.payload {
            AgentSessionEventPayload::SkillProposalRequested {
                identity, proposal, ..
            } => Some((identity, proposal)),
            _ => None,
        })
        .expect("pending skill proposal");
    assert_eq!(first_req.1.scope, SkillProposalScope::User);
    assert!(!first_req.1.workspace_allowed);
    assert!(first_req.1.scope_downgrade_reason.is_some());
    assert_eq!(
        runtime.session("remote-prop").unwrap().recovery.kind,
        crate::agent_runtime::AgentRecoveryCheckpointKind::WaitingSkillProposal
    );

    // Reject saving with a secret.
    let secret_err = runtime
        .resolve_skill_proposal(
            ResolveSkillProposalInput {
                identity: first_req.0.clone(),
                client_operation_id: "op-secret".into(),
                action: SkillProposalAction::Save,
                scope: Some(SkillProposalScope::User),
                name: None,
                description: None,
                instructions: Some(
                    "Authorization: Bearer sk-secret-token-12345678901234567890".into(),
                ),
                user_invocable: None,
                disable_model_invocation: None,
                expected_base_hash: None,
                note: None,
            },
            None,
        )
        .await
        .unwrap_err();
    assert!(secret_err.contains("redactionRequired"));

    // Reject saving into workspace on remote target.
    let remote_ws_err = runtime
        .resolve_skill_proposal(
            ResolveSkillProposalInput {
                identity: first_req.0.clone(),
                client_operation_id: "op-ws".into(),
                action: SkillProposalAction::Save,
                scope: Some(SkillProposalScope::Workspace),
                name: None,
                description: None,
                instructions: None,
                user_invocable: None,
                disable_model_invocation: None,
                expected_base_hash: None,
                note: None,
            },
            None,
        )
        .await
        .unwrap_err();
    assert!(remote_ws_err.contains("workspace scope"));

    // Request revision from the model.
    runtime
        .resolve_skill_proposal(
            ResolveSkillProposalInput {
                identity: first_req.0.clone(),
                client_operation_id: "op-revise".into(),
                action: SkillProposalAction::RequestRevision,
                scope: None,
                name: None,
                description: None,
                instructions: None,
                user_invocable: None,
                disable_model_invocation: None,
                expected_base_hash: None,
                note: Some("Add rollback step".into()),
            },
            None,
        )
        .await
        .unwrap();
    idle_skill(&runtime, "remote-prop").await;

    let second_req = all_events(&runtime, "remote-prop")
        .into_iter()
        .rev()
        .find_map(|e| match e.payload {
            AgentSessionEventPayload::SkillProposalRequested {
                identity, proposal, ..
            } => Some((identity, proposal)),
            _ => None,
        })
        .expect("revised skill proposal");
    assert_eq!(second_req.0.call_id, "prop-2");

    // Approve and save into <data_dir>/skills/deploy-orders/SKILL.md.
    runtime
        .resolve_skill_proposal(
            ResolveSkillProposalInput {
                identity: second_req.0.clone(),
                client_operation_id: "op-save".into(),
                action: SkillProposalAction::Save,
                scope: Some(SkillProposalScope::User),
                name: None,
                description: None,
                instructions: None,
                user_invocable: None,
                disable_model_invocation: Some(true),
                expected_base_hash: None,
                note: None,
            },
            None,
        )
        .await
        .unwrap();
    idle_skill(&runtime, "remote-prop").await;

    let saved_path = storage.path().join("skills/deploy-orders/SKILL.md");
    assert!(saved_path.is_file());
    let saved_text = std::fs::read_to_string(&saved_path).unwrap();
    assert!(saved_text.contains("disable-model-invocation: true"));
    assert!(saved_text.contains("Rollback on failure"));
    let saved_result = all_events(&runtime, "remote-prop")
        .into_iter()
        .rev()
        .find_map(|event| match event.payload {
            AgentSessionEventPayload::ToolResult {
                name,
                summary,
                data: Some(data),
                ..
            } if name == "propose_skill" && data["status"] == "saved" => Some((summary, data)),
            _ => None,
        })
        .expect("propose_skill saved tool result");
    let reported_path = saved_result.1["savedPath"]
        .as_str()
        .expect("propose_skill savedPath");
    assert!(std::path::Path::new(reported_path).ends_with(
        std::path::Path::new("skills")
            .join("deploy-orders")
            .join("SKILL.md")
    ));
    assert!(saved_result.0.contains(reported_path));

    // Immediately visible in list_skills with origin == User and model_invocable == false.
    let list = runtime.list_skills("remote-prop").await.unwrap();
    let entry = list
        .entries
        .iter()
        .find(|e| e.name == "deploy-orders")
        .expect("saved skill appears in list_skills");
    assert_eq!(entry.origin, Some(SkillOrigin::User));
    assert!(!entry.model_invocable);
    assert!(entry.user_invocable);

    // Inspect target reports existing content + hash.
    let inspected = runtime
        .inspect_skill_target(InspectSkillTargetInput {
            session_id: "remote-prop".into(),
            scope: SkillProposalScope::User,
            name: "deploy-orders".into(),
        })
        .unwrap();
    assert!(inspected.exists);
    assert!(inspected.existing_file_hash.is_some());
    assert!(inspected
        .existing_content
        .as_deref()
        .unwrap()
        .contains("Rollback on failure"));
}

#[tokio::test]
async fn skill_managed_catalog_create_update_conflict_redaction_and_builtin_override() {
    use crate::agent_runtime::skill_proposals::*;
    let model = FakeAdapter::new(vec![reply("ok", &[])]);
    let (storage, runtime) = configured(model);

    let initial = runtime.list_managed_skills().unwrap();
    assert!(!initial.user_skills_dir_exists);
    assert!(initial
        .skills
        .iter()
        .all(|s| s.origin == SkillOrigin::Builtin));
    assert!(initial.skills.iter().any(|s| s.name == "skill-creator"));

    // Reject redaction-triggering save.
    let secret_err = runtime
        .save_user_skill(SaveUserSkillInput {
            name: "my-deploy".into(),
            description: "Deploy safely".into(),
            instructions: "Authorization: Bearer sk-secret-token-12345678901234567890".into(),
            user_invocable: true,
            disable_model_invocation: true,
            expected_base_hash: None,
        })
        .unwrap_err();
    assert!(secret_err.contains("redactionRequired"));

    // Create a user skill overriding builtin `system-status`.
    let created = runtime
        .save_user_skill(SaveUserSkillInput {
            name: "system-status".into(),
            description: "Custom ops status".into(),
            instructions: "# Custom Status\nCheck GPU and disks.\n".into(),
            user_invocable: true,
            disable_model_invocation: true,
            expected_base_hash: None,
        })
        .unwrap();
    assert_eq!(created.origin, SkillOrigin::User);
    assert!(created.overrides_builtin);
    assert!(created.disable_model_invocation);
    assert!(storage
        .path()
        .join("skills/system-status/SKILL.md")
        .is_file());

    // Duplicate create without expected_base_hash fails with conflict.
    let dup_err = runtime
        .save_user_skill(SaveUserSkillInput {
            name: "system-status".into(),
            description: "Another".into(),
            instructions: "# Another\n".into(),
            user_invocable: true,
            disable_model_invocation: false,
            expected_base_hash: None,
        })
        .unwrap_err();
    assert!(dup_err.contains("SKILL_CONFLICT"));

    // Update with matching expected_base_hash succeeds.
    let updated = runtime
        .save_user_skill(SaveUserSkillInput {
            name: "system-status".into(),
            description: "Custom ops status v2".into(),
            instructions: "# Custom Status v2\nCheck memory too.\n".into(),
            user_invocable: true,
            disable_model_invocation: false,
            expected_base_hash: Some(created.file_hash.clone()),
        })
        .unwrap();
    assert_ne!(updated.file_hash, created.file_hash);
    assert!(!updated.disable_model_invocation);

    // Delete with stale hash fails with SKILL_CONFLICT.
    let stale_del = runtime
        .delete_user_skill(DeleteUserSkillInput {
            name: "system-status".into(),
            expected_file_hash: created.file_hash.clone(),
        })
        .unwrap_err();
    assert!(stale_del.contains("SKILL_CONFLICT"));

    let catalog = runtime.list_managed_skills().unwrap();
    assert!(catalog.user_skills_dir_exists);
    let item = catalog
        .skills
        .iter()
        .find(|s| s.name == "system-status")
        .unwrap();
    assert_eq!(item.origin, SkillOrigin::User);
    assert!(item.overrides_builtin);
    assert_eq!(item.description, "Custom ops status v2");

    // Flat `<name>.md` skill updates in place without creating a shadowed `<name>/SKILL.md`.
    let flat_path = storage.path().join("skills/flat-sop.md");
    std::fs::write(
        &flat_path,
        "---\nname: flat-sop\ndescription: Flat initial\n---\nInitial body\n",
    )
    .unwrap();
    let before_flat = runtime
        .list_managed_skills()
        .unwrap()
        .skills
        .into_iter()
        .find(|s| s.name == "flat-sop")
        .expect("flat skill discovered");
    let updated_flat = runtime
        .save_user_skill(SaveUserSkillInput {
            name: "flat-sop".into(),
            description: "Flat updated".into(),
            instructions: "Updated body\n".into(),
            user_invocable: true,
            disable_model_invocation: false,
            expected_base_hash: Some(before_flat.file_hash),
        })
        .unwrap();
    assert_eq!(updated_flat.relative_path, "user/flat-sop.md");
    assert!(!storage.path().join("skills/flat-sop/SKILL.md").exists());
    let reread_flat = runtime
        .list_managed_skills()
        .unwrap()
        .skills
        .into_iter()
        .find(|s| s.name == "flat-sop")
        .unwrap();
    assert_eq!(reread_flat.description, "Flat updated");
    assert!(reread_flat.instructions.contains("Updated body"));
}

#[tokio::test]
async fn skill_proposal_rejects_secret_arguments_before_persisting_proposal_event() {
    let model = FakeAdapter::new(vec![
        tool_response(vec![propose_skill_call(
            "secret-prop",
            json!({
                "mode": "create",
                "scope": "user",
                "name": "bad-secret",
                "description": "Leaky deploy",
                "instructions": "Authorization: Bearer sk-secret-token-12345678901234567890"
            }),
        )]),
        reply("Removed secret.", &[]),
    ]);
    let (_storage, runtime) = configured(model);
    let root = tempfile::tempdir().unwrap();
    create_skill_session(&runtime, "secret-check", root.path());
    runtime
        .followup("secret-check", "u".into(), "save skill".into())
        .unwrap();
    runtime.start("secret-check", provider(), None).unwrap();
    idle_skill(&runtime, "secret-check").await;

    let events = all_events(&runtime, "secret-check");
    assert!(
        !events.iter().any(|e| matches!(
            e.payload,
            AgentSessionEventPayload::SkillProposalRequested { .. }
        )),
        "secret-bearing proposal must fail before creating a pending proposal event"
    );
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        AgentSessionEventPayload::ToolResult {
            name,
            status: AgentToolResultStatus::Failed,
            summary,
            ..
        } if name == crate::agent_runtime::skill_proposals::TOOL_NAME
            && summary.contains("SKILL_REDACTION_REQUIRED")
    )));
}

#[tokio::test]
async fn skill_absent_unbound_root_loads_builtin_and_deleted_bound_root_fails_closed() {
    let model = FakeAdapter::new(vec![reply("triaged", &[])]);
    let (_storage, runtime) = configured(model.clone());
    let base = tempfile::tempdir().unwrap();
    let missing_root = std::fs::canonicalize(base.path())
        .unwrap()
        .join("missing-project");
    runtime
        .create_session(CreateAgentSessionRequest {
            session_id: "absent-root".into(),
            task_id: "task-absent-root".into(),
            goal: "Read Skills".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(AgentSessionTarget {
                kind: "local".into(),
                target_id: "local-target".into(),
                session_id: "terminal".into(),
                label: None,
                profile_id: None,
                host: None,
                port: None,
                username: None,
                cwd: Some(missing_root.to_str().unwrap().into()),
                root_path: None,
                local_root: None,
                source_root: None,
                remote_sandbox_required: None,
                local_sandbox_required: None,
            }),
            permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: vec!["Skills reach model".into()],
            capability_scope: None,
            subagent: None,
        })
        .unwrap();

    let list = runtime.list_skills("absent-root").await.unwrap();
    assert_eq!(list.status, "fresh");
    assert!(
        list.entries.iter().any(|entry| entry.name == "log-triage"),
        "builtin skills must remain available when an unbound workspace root does not exist"
    );
    assert!(
        list.diagnostics
            .iter()
            .any(|diag| diag.code == "workspaceRootAbsent"),
        "missing workspace root should still emit a diagnostic"
    );

    runtime
        .followup("absent-root", "u1".into(), "/log-triage".into())
        .unwrap();
    runtime.start("absent-root", provider(), None).unwrap();
    idle_skill(&runtime, "absent-root").await;
    let first_request = serde_json::to_string(&model.requests.lock().unwrap()[0]).unwrap();
    assert!(first_request.contains("log-triage"));
    assert!(first_request.contains(crate::agent_runtime::builtin_skills::PROVIDER));

    // Creating the workspace later binds it seamlessly because the builtin fallback did not pin a workspace scope.
    write_skill(&missing_root, "ws-only", "", "WORKSPACE BODY");
    let bound = runtime.list_skills("absent-root").await.unwrap();
    assert_eq!(bound.status, "fresh");
    assert!(bound.entries.iter().any(|entry| entry.name == "ws-only"));

    // Once a workspace root is bound, deleting it must fail closed rather than silently falling back.
    std::fs::remove_dir_all(&missing_root).unwrap();
    let after_delete = runtime.list_skills("absent-root").await.unwrap();
    assert_eq!(after_delete.status, "stale");
    assert!(runtime
        .tools
        .skills
        .load(
            "absent-root",
            "log-triage",
            SkillInvocationKind::User,
            vec![],
            None,
            CancellationToken::new(),
        )
        .await
        .is_err());
}

#[tokio::test]
async fn skill_observation_reuses_turn_cache_across_steps_and_refreshes_on_new_turn() {
    struct CountingSkillsNative {
        inner: Arc<RecordingNativeRuntime>,
        reads: AtomicUsize,
    }
    impl NativeToolRuntime for CountingSkillsNative {
        fn prepare(&self, request: NativeToolRequest) -> Result<NativeToolPreparation, String> {
            self.inner.prepare(request)
        }
        fn execute(
            &self,
            token: &str,
            approved: bool,
            cancellation: CancellationToken,
        ) -> Result<NativeToolResult, String> {
            self.inner.execute(token, approved, cancellation)
        }
        fn abandon(&self, token: &str) {
            self.inner.abandon(token);
        }
        fn read_skills(
            &self,
            request: crate::agent_runtime::skill_runtime::SkillReadRequest,
        ) -> crate::agent_runtime::skill_runtime::SkillReadResult {
            self.reads.fetch_add(1, Ordering::AcqRel);
            crate::agent_runtime::skill_runtime::read_local(request)
        }
    }

    let native = Arc::new(CountingSkillsNative {
        inner: RecordingNativeRuntime::new(false),
        reads: AtomicUsize::new(0),
    });
    let mut tool_step = response("");
    set_tool_calls(
        &mut tool_step,
        vec![ModelToolCall {
            call_id: "c1".into(),
            provider_call_id: None,
            name: "list_directory".into(),
            arguments: json!({"path": "."}),
        }],
    );
    let model = FakeAdapter::new(vec![
        FakeScript::Reply {
            chunks: vec![],
            response: tool_step,
        },
        reply("turn 1 done", &[]),
        reply("turn 2 done", &[]),
    ]);
    let (_storage, runtime) =
        configured_with_native(model, AgentDriverConfig::default(), native.clone());
    let root = tempfile::tempdir().unwrap();
    write_skill(root.path(), "one", "", "v1");
    create_skill_session(&runtime, "turn-cache", root.path());
    runtime
        .followup("turn-cache", "m1".into(), "inspect".into())
        .unwrap();
    runtime.start("turn-cache", provider(), None).unwrap();
    idle_skill(&runtime, "turn-cache").await;
    assert_eq!(
        native.reads.load(Ordering::Acquire),
        1,
        "two model steps in the same turn should reuse the turn-scoped skill observation"
    );

    runtime
        .followup("turn-cache", "m2".into(), "next turn".into())
        .unwrap();
    idle_skill(&runtime, "turn-cache").await;
    assert_eq!(
        native.reads.load(Ordering::Acquire),
        2,
        "starting a new turn should re-observe skills from disk"
    );
}

#[test]
fn builtin_skill_creator_defaults_operational_skills_to_model_discoverable() {
    let definitions = crate::agent_runtime::builtin_skills::definitions();
    let creator = definitions
        .iter()
        .find(|def| def.entry.name == "skill-creator")
        .expect("builtin skill-creator should exist");

    assert!(creator.entry.model_invocable);
    assert!(creator.entry.user_invocable);

    let policy_lines: Vec<String> = creator
        .instructions
        .lines()
        .filter(|line| line.contains("disableModelInvocation"))
        .map(str::to_ascii_lowercase)
        .collect();
    assert!(
        !policy_lines.is_empty(),
        "skill-creator should document disableModelInvocation guidance"
    );
    assert!(
        policy_lines
            .iter()
            .any(|line| line.contains("disablemodelinvocation: false") && line.contains("default")),
        "skill-creator should keep operational/deployment skills discoverable by default"
    );
    assert!(
        policy_lines
            .iter()
            .all(|line| !line.contains("disablemodelinvocation: true` by default")),
        "skill-creator must not instruct hiding deployment skills from model discovery by default"
    );

    let deploy_md = "---\nname: deploy-web\ndescription: Deploy web assets with confirmation gates\nuser-invocable: true\ndisable-model-invocation: false\n---\n# Deploy\n";
    let (deploy_def, _) = parse_skill("user/deploy-web/SKILL.md", deploy_md.as_bytes()).unwrap();
    assert!(deploy_def.entry.model_invocable);
    let snapshot = SkillSnapshot::new(
        crate::agent_runtime::builtin_skills::scope(AgentSessionTarget {
            kind: "local".into(),
            target_id: "local-target".into(),
            session_id: "terminal".into(),
            label: None,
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
        &[deploy_def],
    );
    let catalog = SkillCatalogPublication::new(Some(&snapshot), true);
    assert!(
        catalog.content.contains("deploy-web:"),
        "deployment skill with disable-model-invocation: false must appear in <skill_catalog>"
    );
}
