use super::*;
include!("inbox_steer.rs");
include!("reliable_submission.rs");
include!("model_retry.rs");
include!("stream_performance.rs");
include!("recorded_ui.rs");
include!("historical_readonly.rs");
include!("terminal_reconnect.rs");
include!("execution_observation.rs");
include!("input_measurement.rs");
include!("user_question_workflow.rs");

#[test]
fn archived_sessions_unload_events_and_reload_lazily_within_bound() {
    let (root, store) = configured();
    for idx in 1..=4 {
        let id = format!("archived-{idx}");
        let request = CreateAgentSessionRequest {
            session_id: id.clone(),
            task_id: format!("task-{idx}"),
            goal: format!("goal {idx}"),
            parent_session_id: None,
            continued_from_session_id: None,
            target: None,
            permission_mode: None,
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        };
        store.create(request).unwrap();
        let archived = store.archive(&id).unwrap();
        assert!(archived.archived);
        let inner = store.lock_configured().unwrap();
        assert!(!inner.sessions[&id].events_loaded);
        assert!(inner.sessions[&id].events.is_empty());
        assert_eq!(inner.sessions[&id].event_count, archived.event_count);
    }

    let reopened = AgentSessionStore::default();
    reopened.configure(root.path().to_path_buf()).unwrap();
    let page = reopened
        .list_page(AgentSessionListRequest {
            cursor: None,
            limit: 10,
        })
        .unwrap();
    assert_eq!(page.sessions.len(), 4);
    for item in &page.sessions {
        assert!(item.archived);
        assert!(item.event_count >= 3);
    }
    {
        let inner = reopened.lock_configured().unwrap();
        assert!(inner.sessions.values().all(|record| !record.events_loaded));
    }

    for idx in 1..=4 {
        let id = format!("archived-{idx}");
        let snap = reopened.snapshot(&id).unwrap();
        assert_eq!(snap.header.session_id, id);
        let events = reopened
            .events_page(AgentSessionEventsRequest {
                session_id: id,
                cursor: None,
                limit: 10,
            })
            .unwrap();
        assert!(!events.events.is_empty());
    }
    let resident_archived = reopened
        .lock_configured()
        .unwrap()
        .sessions
        .values()
        .filter(|record| record.archived && record.events_loaded)
        .count();
    assert!(resident_archived <= MAX_RESIDENT_ARCHIVED_SESSIONS);
}

#[test]
fn driver_metrics_and_snapshot_cache_follow_commits_and_replay() {
    let (root, store) = configured();
    create(&store);
    begin_prepared_request(&store);
    let before = store.snapshot("session-1").unwrap();
    let cache = store.lock_configured().unwrap().sessions["session-1"]
        .snapshot_cache
        .clone();
    assert!(cache.get().is_some());
    assert_eq!(store.snapshot("session-1").unwrap(), before);
    assert!(Arc::ptr_eq(
        &cache,
        &store.lock_configured().unwrap().sessions["session-1"].snapshot_cache
    ));
    let usage = AgentSessionEventPayload::RequestUsage {
        request_id: "request-1".into(),
        usage: super::super::AgentTokenUsage {
            output_tokens: Some(32),
            ..Default::default()
        },
        finish_reason: super::super::AgentStopReason::Stop,
    };
    // A rejected batch must not leak its provisional counters or snapshot.
    assert!(store
        .append_batch(
            "session-1",
            vec![
                AgentScopedPayload {
                    turn_id: Some("turn-1".into()),
                    step_id: Some("step-1".into()),
                    payload: usage.clone()
                },
                AgentScopedPayload {
                    turn_id: Some("turn-1".into()),
                    step_id: Some("step-1".into()),
                    payload: AgentSessionEventPayload::StepEnd {
                        reason: String::new()
                    }
                },
            ]
        )
        .is_err());
    assert_eq!(store.driver_metrics("session-1").unwrap().model_tokens, 0);
    assert_eq!(store.snapshot("session-1").unwrap(), before);
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            usage,
        )
        .unwrap();
    let metrics = store.driver_metrics("session-1").unwrap();
    assert_eq!(
        (
            metrics.model_tokens,
            metrics.started_turns,
            metrics.turn_steps
        ),
        (32, 1, 1)
    );
    assert!(!Arc::ptr_eq(
        &cache,
        &store.lock_configured().unwrap().sessions["session-1"].snapshot_cache
    ));
    let reopened = AgentSessionStore::default();
    reopened.configure(root.path().to_path_buf()).unwrap();
    let replayed = reopened.driver_metrics("session-1").unwrap();
    assert_eq!(
        (
            replayed.model_tokens,
            replayed.started_turns,
            replayed.turn_steps
        ),
        (32, 1, 1)
    );
    assert_eq!(
        reopened.snapshot("session-1").unwrap(),
        store.snapshot("session-1").unwrap()
    );
}

#[test]
fn snapshot_uncertainty_tracks_dispatched_tools_until_their_exact_result() {
    let event = |seq, step: &str, payload| {
        AgentSessionEvent::new(
            "session".into(),
            seq,
            1_000 + seq,
            Some("turn".into()),
            Some(step.into()),
            payload,
        )
    };
    let dispatched = event(
        0,
        "step-1",
        AgentSessionEventPayload::ToolExecution {
            call_id: "call-1".into(),
            status: super::super::AgentToolExecutionStatus::Dispatched,
            idempotency: "no".into(),
        },
    );
    let result = event(
        1,
        "step-1",
        AgentSessionEventPayload::ToolResult {
            call_id: "call-1".into(),
            name: "exec_command".into(),
            status: super::super::AgentToolResultStatus::Completed,
            summary: "done".into(),
            data: None,
            duration_ms: None,
            evidence_refs: Vec::new(),
        },
    );
    assert!(has_uncertain_tool_executions(std::slice::from_ref(
        &dispatched
    )));
    assert!(!has_uncertain_tool_executions(&[
        dispatched.clone(),
        result.clone()
    ]));
    let uncertain = AgentSessionEvent {
        payload: AgentSessionEventPayload::ToolResult {
            call_id: "call-1".into(),
            name: "terminal_execute".into(),
            status: super::super::AgentToolResultStatus::Uncertain,
            summary: "cooperative completion was lost".into(),
            data: Some(serde_json::json!({ "state": "uncertain", "noAutoReplay": true })),
            duration_ms: None,
            evidence_refs: Vec::new(),
        },
        ..result.clone()
    };
    assert!(has_uncertain_tool_executions(&[
        dispatched.clone(),
        uncertain,
    ]));
    let wrong_step = AgentSessionEvent {
        step_id: Some("step-2".into()),
        ..result
    };
    assert!(has_uncertain_tool_executions(&[dispatched, wrong_step]));
}

#[test]
fn stream_delta_validation_accepts_provider_whitespace_but_rejects_oversized_chunks() {
    assert_eq!(validate_optional_stream_delta(None, "stream delta"), Ok(()));
    assert_eq!(
        validate_optional_stream_delta(Some(""), "stream delta"),
        Ok(())
    );
    assert_eq!(
        validate_optional_stream_delta(Some(" \r\n\t"), "stream delta"),
        Ok(())
    );
    assert_eq!(
        validate_optional_stream_delta(
            Some(&"x".repeat(MAX_AGENT_STREAM_DELTA_BYTES)),
            "stream delta",
        ),
        Ok(())
    );
    assert_eq!(
        validate_optional_stream_delta(
            Some(&"x".repeat(MAX_AGENT_STREAM_DELTA_BYTES + 1)),
            "stream delta",
        ),
        Err(format!(
            "stream delta exceeds {MAX_AGENT_STREAM_DELTA_BYTES} bytes"
        ))
    );
}

#[test]
fn generated_title_is_durable_and_preserves_goal() {
    let (root, store) = configured();
    create(&store);
    store
        .set_generated_title("session-1", "排查 Nginx".into())
        .unwrap();
    store
        .set_generated_title("session-1", "重复结果".into())
        .unwrap();
    let snapshot = store.snapshot("session-1").unwrap();
    assert_eq!(snapshot.header.title.as_deref(), Some("排查 Nginx"));
    assert_eq!(snapshot.header.goal, "Inspect nginx");
    let restored = AgentSessionStore::default();
    restored.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        restored.snapshot("session-1").unwrap().header.title,
        snapshot.header.title
    );
    store
        .rename(AgentSessionRenameInput {
            session_id: "session-1".into(),
            expected_revision: snapshot.event_count,
            client_operation_id: "manual-after-auto".into(),
            title: "我的标题".into(),
        })
        .unwrap();
    store
        .set_generated_title("session-1", "过期结果".into())
        .unwrap();
    assert_eq!(
        store.snapshot("session-1").unwrap().header.title.as_deref(),
        Some("我的标题")
    );
}

#[test]
fn generated_title_does_not_modify_archived_or_ended_sessions() {
    let (_root, store) = configured();
    create(&store);
    let ended = store
        .end("session-1", AgentSessionStatus::Completed, None)
        .unwrap();
    store
        .set_generated_title("session-1", "延迟摘要".into())
        .unwrap();
    assert_eq!(
        store.snapshot("session-1").unwrap().event_count,
        ended.event_count
    );
    let archived = store.archive("session-1").unwrap();
    store
        .set_generated_title("session-1", "延迟摘要".into())
        .unwrap();
    let snapshot = store.snapshot("session-1").unwrap();
    assert_eq!(snapshot.event_count, archived.event_count);
    assert!(snapshot.header.title.is_none());
}

#[test]
fn generated_title_never_overwrites_a_manual_rename() {
    let (_root, store) = configured();
    create(&store);
    let revision = store.snapshot("session-1").unwrap().event_count;
    store
        .rename(AgentSessionRenameInput {
            session_id: "session-1".into(),
            expected_revision: revision,
            client_operation_id: "manual-before-auto".into(),
            title: "用户标题".into(),
        })
        .unwrap();
    store
        .set_generated_title("session-1", "后台摘要".into())
        .unwrap();
    let snapshot = store.snapshot("session-1").unwrap();
    assert_eq!(snapshot.header.title.as_deref(), Some("用户标题"));
    assert_eq!(snapshot.event_count, revision + 1);
}

#[test]
fn title_submission_uses_committed_message_after_preselecting_model() {
    let (_root, store) = configured();
    create(&store);
    assert_eq!(store.title_submission("session-1", "first").unwrap(), None);
    store
        .append(
            "session-1",
            None,
            None,
            AgentSessionEventPayload::SessionModelSelected {
                provider: super::super::AgentSubagentModel {
                    route_id: "route-1".into(),
                    model_id: "model-1".into(),
                    reasoning_effort: None,
                    route_revision: None,
                },
            },
        )
        .unwrap();
    assert_eq!(store.title_submission("session-1", "first").unwrap(), None);
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("first", "检查磁盘空间并清理缓存"),
        )
        .unwrap();
    assert_eq!(
        store
            .title_submission("session-1", "first")
            .unwrap()
            .as_deref(),
        Some("检查磁盘空间并清理缓存")
    );
    assert_eq!(
        store.snapshot("session-1").unwrap().header.goal,
        "Inspect nginx"
    );
}

#[test]
fn title_submission_identity_survives_claim_retry_and_restart() {
    let (root, store) = configured();
    create(&store);
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("first", "排查 Nginx"),
        )
        .unwrap();
    store.claim_turn("session-1").unwrap();
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("second", "检查磁盘空间"),
        )
        .unwrap();
    let revision = store.snapshot("session-1").unwrap().event_count;
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("first", "排查 Nginx"),
        )
        .unwrap();
    assert_eq!(store.snapshot("session-1").unwrap().event_count, revision);
    let restored = AgentSessionStore::default();
    restored.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        restored
            .title_submission("session-1", "first")
            .unwrap()
            .as_deref(),
        Some("排查 Nginx")
    );
    assert_eq!(
        restored.title_submission("session-1", "second").unwrap(),
        None
    );
    assert_eq!(
        restored
            .title_submission("session-1", "uncommitted")
            .unwrap(),
        None
    );
}

#[test]
fn title_submission_skips_explicit_titles_before_requesting_a_model() {
    let (_root, store) = configured();
    create(&store);
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("first", "排查 Nginx"),
        )
        .unwrap();
    let revision = store.snapshot("session-1").unwrap().event_count;
    store
        .rename(AgentSessionRenameInput {
            session_id: "session-1".into(),
            expected_revision: revision,
            client_operation_id: "rename-before-request".into(),
            title: "我的会话".into(),
        })
        .unwrap();
    assert_eq!(store.title_submission("session-1", "first").unwrap(), None);
}

fn configured() -> (tempfile::TempDir, AgentSessionStore) {
    let root = tempfile::tempdir().unwrap();
    let store = AgentSessionStore::default();
    store.configure(root.path().to_path_buf()).unwrap();
    (root, store)
}

fn create(store: &AgentSessionStore) {
    store
        .create(CreateAgentSessionRequest {
            session_id: "session-1".into(),
            task_id: "task-1".into(),
            goal: "Inspect nginx".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: None,
            permission_mode: None,
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
}

fn message(id: &str, content: &str) -> AgentInboxMessage {
    AgentInboxMessage {
        images: Vec::new(),
        message_id: id.into(),
        client_submission_id: Some(id.into()),
        content: content.into(),
        source: AgentMessageSource::user(),
        terminal_context: None,
    }
}

fn log_path(root: &tempfile::TempDir) -> PathBuf {
    root.path().join("agent/sessions/session-1.jsonl")
}

fn begin_prepared_request(store: &AgentSessionStore) -> crate::llm::runtime::RequestSnapshot {
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            None,
            AgentSessionEventPayload::TurnStart,
        )
        .unwrap();
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::StepStart,
        )
        .unwrap();
    let snapshot = crate::llm::runtime::RequestSnapshot::Prepared {
        route_id: "route-a".into(),
        route_revision: 4,
        adapter_id: "chat-completions".into(),
        model_id: "model-a".into(),
        catalog_version: 1,
        capabilities: crate::llm::catalog::fixture_definition(
            crate::llm::config::AiProviderKind::OpenAiCompatible,
            8192,
        ),
        endpoint_identity: "https://example.test/v1/chat/completions".into(),
        replay_domain_id: "domain-a".into(),
        reasoning_effort: None,
        output_tokens: 8192,
        retry_policy: Default::default(),
        timeouts: Default::default(),
        purpose: "step".into(),
        preparation_version: 1,
        projection_policy: "immutable-png-v1-strict".into(),
        content_hash: crate::llm::runtime::digest(b"request"),
        images: Vec::new(),
    };
    let series = crate::agent_runtime::AgentRequestSeries {
        series_id: "series-1".into(),
        request_index: 0,
        starts_series: true,
    };
    store
        .append_batch(
            "session-1",
            vec![
                AgentScopedPayload {
                    turn_id: Some("turn-1".into()),
                    step_id: Some("step-1".into()),
                    payload: AgentSessionEventPayload::RequestHeader {
                        request_id: "request-1".into(),
                        snapshot: snapshot.clone(),
                        snapshot_digest: snapshot.digest(),
                        provider_id: "route-a".into(),
                        model: "model-a".into(),
                        reasoning_effort: None,
                        reason: crate::agent_runtime::AgentRequestReason::Initial,
                        series: series.clone(),
                        snapshot_reason: crate::agent_runtime::AgentRequestSnapshotReason::Initial,
                        system_prompt: "system".into(),
                        tool_schemas: Vec::new(),
                        attempt: 1,
                    },
                },
                AgentScopedPayload {
                    turn_id: Some("turn-1".into()),
                    step_id: Some("step-1".into()),
                    payload: AgentSessionEventPayload::RequestStart {
                        request_id: "request-1".into(),
                        header_request_id: "request-1".into(),
                        provider_id: "route-a".into(),
                        model: "model-a".into(),
                        reasoning_effort: None,
                        reason: crate::agent_runtime::AgentRequestReason::Initial,
                        series,
                        attempt: 1,
                    },
                },
            ],
        )
        .unwrap();
    snapshot
}

#[test]
fn execution_surface_is_persisted_in_session_created_and_restored_from_header() {
    let (root, store) = configured();
    let snapshot = store
        .create(CreateAgentSessionRequest {
            session_id: "visible-session".into(),
            task_id: "visible-task".into(),
            goal: "Show commands in the bound terminal".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: None,
            permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
            execution_surface: AgentExecutionSurface::BoundTerminal,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    assert_eq!(
        snapshot.header.execution_surface,
        AgentExecutionSurface::BoundTerminal
    );
    assert!(matches!(
        &store.all_events("visible-session").unwrap()[0].payload,
        AgentSessionEventPayload::SessionCreated {
            execution_surface: AgentExecutionSurface::BoundTerminal,
            ..
        }
    ));

    drop(store);
    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        restarted
            .snapshot("visible-session")
            .unwrap()
            .header
            .execution_surface,
        AgentExecutionSurface::BoundTerminal
    );
}

#[test]
fn pre_surface_semantics_v1_sessions_restore_frozen_values_without_rewrite() {
    let root = tempfile::tempdir().unwrap();
    let sessions_root = root.path().join("agent/sessions");
    fs::create_dir_all(&sessions_root).unwrap();
    let fixtures = [
        (
            "pre-semantics-direct",
            "direct",
            AgentExecutionSurface::Direct,
        ),
        (
            "pre-semantics-visible",
            "boundTerminal",
            AgentExecutionSurface::BoundTerminal,
        ),
    ];
    let mut persisted = Vec::new();
    for (session_id, stored_surface, _) in fixtures {
        let bytes = format!(
            "{}\n",
            serde_json::json!({
                "version": 5,
                "sessionId": session_id,
                "seq": 0,
                "timeUnixMs": 1_000,
                "type": "session/created",
                "data": {
                    "taskId": format!("task-{session_id}"),
                    "goal": "Restore a session persisted before Phase 1 semantics",
                    "executionSurface": stored_surface,
                },
            })
        )
        .into_bytes();
        let path = sessions_root.join(format!("{session_id}.jsonl"));
        fs::write(&path, &bytes).unwrap();
        persisted.push((path, bytes));
    }

    let store = AgentSessionStore::default();
    store.configure(root.path().to_path_buf()).unwrap();

    for (session_id, _, expected_surface) in fixtures {
        assert_eq!(
            store.snapshot(session_id).unwrap().header.execution_surface,
            expected_surface
        );
    }
    for (path, original_bytes) in persisted {
        assert_eq!(fs::read(path).unwrap(), original_bytes);
    }
}

#[test]
fn agent_workspace_target_switch_preserves_history_and_freezes_new_authority() {
    let (root, store) = configured();
    let old_target = target();
    let original = CreateAgentSessionRequest {
        session_id: "agent-workspace-source".into(),
        task_id: "agent-workspace-source-task".into(),
        goal: "Inspect current host".into(),
        parent_session_id: None,
        continued_from_session_id: None,
        target: Some(old_target.clone()),
        permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
        execution_surface: AgentExecutionSurface::BoundTerminal,
        success_criteria: vec![],
        capability_scope: None,
        subagent: None,
    };
    store.create(original.clone()).unwrap();
    let destination = AgentSessionTarget {
        kind: "remote".into(),
        target_id: "terminal-agent-workspace-destination".into(),
        session_id: "agent-workspace-destination".into(),
        profile_id: Some("agent-workspace-profile".into()),
        host: Some("192.0.2.24".into()),
        port: Some(22),
        username: Some("dev".into()),
        cwd: None,
        local_root: None,
        source_root: None,
        remote_sandbox_required: None,
        local_sandbox_required: None,
        root_path: None,
        label: None,
    };
    let request = CreateAgentSessionRequest {
        session_id: "agent-workspace-continuation".into(),
        task_id: "agent-workspace-continuation-task".into(),
        continued_from_session_id: Some(original.session_id.clone()),
        target: Some(destination.clone()),
        ..original
    };
    assert!(
        store.create(request.clone()).is_err(),
        "ordinary continuation cannot cross logins"
    );
    let source = store.snapshot("agent-workspace-source").unwrap();
    let continued = store.continue_on_target(request.clone()).unwrap();
    assert_eq!(continued.header.target, Some(destination));
    assert_eq!(
        continued.header.execution_surface,
        AgentExecutionSurface::BoundTerminal
    );
    assert_eq!(store.snapshot("agent-workspace-source").unwrap(), source);
    assert!(continued.inbox.next_step.is_empty());
    assert_eq!(
        store.continue_on_target(request.clone()).unwrap(),
        continued
    );
    assert!(store
        .continue_on_target(CreateAgentSessionRequest {
            execution_surface: AgentExecutionSurface::Direct,
            ..request.clone()
        })
        .is_err());
    let restored = AgentSessionStore::default();
    restored.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        restored.snapshot("agent-workspace-continuation").unwrap(),
        continued
    );
    store
        .append(
            "agent-workspace-source",
            Some("agent-workspace-turn".into()),
            None,
            AgentSessionEventPayload::TurnStart,
        )
        .unwrap();
    assert!(store
        .continue_on_target(CreateAgentSessionRequest {
            session_id: "agent-workspace-busy-destination".into(),
            task_id: "agent-workspace-busy-task".into(),
            ..request
        })
        .unwrap_err()
        .contains("settled"));
}

#[test]
fn agent_workspace_target_switch_rejects_unsettled_descendants_of_an_idle_source() {
    let (_root, store) = configured();
    let original = CreateAgentSessionRequest {
        session_id: "session-1".into(),
        task_id: "task-1".into(),
        goal: "Inspect source target".into(),
        parent_session_id: None,
        continued_from_session_id: None,
        target: Some(target()),
        permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
        execution_surface: AgentExecutionSurface::BoundTerminal,
        success_criteria: vec![],
        capability_scope: None,
        subagent: None,
    };
    store.create(original.clone()).unwrap();
    let (child, descriptor) = child_request();
    store
        .create_child_with_descriptor("session-1", child, descriptor)
        .unwrap();
    store
        .append(
            "child-1",
            Some("child-turn".into()),
            None,
            AgentSessionEventPayload::TurnStart,
        )
        .unwrap();
    let source = store.snapshot("session-1").unwrap();
    assert_eq!(source.status, AgentSessionStatus::Idle);
    let request = CreateAgentSessionRequest {
        session_id: "agent-workspace-child-switch".into(),
        task_id: "agent-workspace-child-switch-task".into(),
        continued_from_session_id: Some("session-1".into()),
        target: Some(AgentSessionTarget {
            target_id: "target-2".into(),
            session_id: "terminal-2".into(),
            ..target()
        }),
        ..original
    };
    assert!(store
        .continue_on_target(request.clone())
        .unwrap_err()
        .contains("settled child"));
    assert!(store.snapshot("agent-workspace-child-switch").is_err());
    assert_eq!(store.snapshot("session-1").unwrap(), source);
    store.cancel("child-1").unwrap();
    assert!(store.continue_on_target(request).is_ok());
}

#[test]
fn terminal_continuation_links_full_history_without_rebinding_the_old_target() {
    let (root, store) = configured();
    let old_target = target();
    store
        .create(CreateAgentSessionRequest {
            session_id: "historical-root".into(),
            task_id: "historical-task".into(),
            goal: "Explain the result".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(old_target.clone()),
            permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
            execution_surface: AgentExecutionSurface::Direct,
            success_criteria: vec!["Explain the result".into()],
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    let new_target = AgentSessionTarget {
        target_id: "target-2".into(),
        session_id: "terminal-2".into(),
        ..old_target.clone()
    };
    let continued = CreateAgentSessionRequest {
        session_id: "continued-root".into(),
        task_id: "continued-task".into(),
        goal: "Explain the result".into(),
        parent_session_id: None,
        continued_from_session_id: Some("historical-root".into()),
        target: Some(new_target.clone()),
        permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
        execution_surface: AgentExecutionSurface::Direct,
        success_criteria: vec!["Explain the result".into()],
        capability_scope: None,
        subagent: None,
    };
    assert!(store
        .create(CreateAgentSessionRequest {
            target: Some(old_target.clone()),
            ..continued.clone()
        })
        .is_err());
    let snapshot = store.create(continued).unwrap();
    assert_eq!(
        snapshot.header.continued_from_session_id.as_deref(),
        Some("historical-root")
    );
    assert_eq!(snapshot.header.target.as_ref(), Some(&new_target));
    assert_eq!(
        store
            .snapshot("historical-root")
            .unwrap()
            .header
            .target
            .as_ref(),
        Some(&old_target)
    );
    store.archive("historical-root").unwrap();
    assert!(store
        .delete_archived("historical-root")
        .unwrap_err()
        .contains("referenced"));

    let restored = AgentSessionStore::default();
    restored.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        restored
            .snapshot("continued-root")
            .unwrap()
            .header
            .continued_from_session_id
            .as_deref(),
        Some("historical-root")
    );
}

#[test]
fn terminal_continuation_model_context_excludes_old_tool_effects() {
    let (_root, store) = configured();
    let old_target = target();
    store
        .create(CreateAgentSessionRequest {
            session_id: "historical-root".into(),
            task_id: "historical-task".into(),
            goal: "Explain the result".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(old_target.clone()),
            permission_mode: None,
            execution_surface: AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    store
        .append(
            "historical-root",
            Some("turn-1".into()),
            None,
            AgentSessionEventPayload::TurnStart,
        )
        .unwrap();
    store
        .append(
            "historical-root",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::StepStart,
        )
        .unwrap();
    store
        .append(
            "historical-root",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::UserMessage {
                message: message("old-question", "What happened before the terminal closed?"),
            },
        )
        .unwrap();
    store
        .create(CreateAgentSessionRequest {
            session_id: "continued-root".into(),
            task_id: "continued-task".into(),
            goal: "Explain the result".into(),
            parent_session_id: None,
            continued_from_session_id: Some("historical-root".into()),
            target: Some(AgentSessionTarget {
                target_id: "target-2".into(),
                session_id: "terminal-2".into(),
                ..old_target
            }),
            permission_mode: None,
            execution_surface: AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    let inherited = store.inherited_surface("continued-root").unwrap().unwrap();
    assert_eq!(inherited.messages.len(), 1);
    let AgentSurfaceMessage::User {
        content, source, ..
    } = &inherited.messages[0]
    else {
        panic!("historical context should be a single source-attributed message")
    };
    assert_eq!(source.kind, AgentMessageSourceKind::SessionReference);
    assert!(content.contains("What happened before the terminal closed?"));
    assert!(content.contains("Never retry them automatically"));
    assert!(content.contains("ask for clarification without calling tools"));
}

#[test]
fn prepared_response_may_omit_replay_only_for_redacted_ephemeral_terminal_arguments() {
    let (root, store) = configured();
    create(&store);
    begin_prepared_request(&store);

    let missing_replay = store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::AssistantMessage {
                message_id: "ordinary-response".into(),
                content: vec![AgentAssistantContentBlock::Text {
                    text: "ordinary response".into(),
                }],
                usage: crate::agent_runtime::AgentTokenUsage::default(),
                stop_reason: crate::agent_runtime::AgentStopReason::Stop,
                interrupted: false,
                replay: None,
            },
        )
        .unwrap_err();
    assert!(missing_replay.contains("REPLAY_CAPTURE_MISSING"));

    let call = super::super::recorded_tool_call(crate::llm::types::ModelToolCall {
        call_id: "write-1".into(),
        provider_call_id: None,
        name: "write_terminal_input".into(),
        arguments: serde_json::json!({
            "inputKind": "text",
            "text": "systemctl status nginx\n",
        }),
    });
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::AssistantMessage {
                message_id: "ephemeral-terminal-response".into(),
                content: vec![AgentAssistantContentBlock::ToolCall {
                    call: Box::new(call),
                }],
                usage: crate::agent_runtime::AgentTokenUsage::default(),
                stop_reason: crate::agent_runtime::AgentStopReason::ToolCalls,
                interrupted: false,
                replay: None,
            },
        )
        .unwrap();

    let encoded = serde_json::to_string(&store.all_events("session-1").unwrap()).unwrap();
    assert!(!encoded.contains("systemctl status nginx"));
    assert!(encoded.contains("contentPersisted"));
    drop(store);

    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    assert!(restarted.snapshot("session-1").is_ok());
}

#[test]
fn ui_pages_hide_private_replay_while_restart_keeps_same_domain_authority() {
    let (root, store) = configured();
    create(&store);
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            None,
            AgentSessionEventPayload::TurnStart,
        )
        .unwrap();
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::StepStart,
        )
        .unwrap();
    let snapshot = crate::llm::runtime::RequestSnapshot::Prepared {
        route_id: "route-a".into(),
        route_revision: 4,
        adapter_id: "chat-completions".into(),
        model_id: "model-a".into(),
        catalog_version: 1,
        capabilities: crate::llm::catalog::fixture_definition(
            crate::llm::config::AiProviderKind::OpenAiCompatible,
            8192,
        ),
        endpoint_identity: "https://example.test/v1/chat/completions".into(),
        replay_domain_id: "domain-a".into(),
        reasoning_effort: None,
        output_tokens: 8192,
        retry_policy: Default::default(),
        timeouts: Default::default(),
        purpose: "step".into(),
        preparation_version: 1,
        projection_policy: "immutable-png-v1-strict".into(),
        content_hash: crate::llm::runtime::digest(b"request"),
        images: Vec::new(),
    };
    let series = crate::agent_runtime::AgentRequestSeries {
        series_id: "series-1".into(),
        request_index: 0,
        starts_series: true,
    };
    store
        .append_batch(
            "session-1",
            vec![
                AgentScopedPayload {
                    turn_id: Some("turn-1".into()),
                    step_id: Some("step-1".into()),
                    payload: AgentSessionEventPayload::RequestHeader {
                        request_id: "request-1".into(),
                        snapshot: snapshot.clone(),
                        snapshot_digest: snapshot.digest(),
                        provider_id: "route-a".into(),
                        model: "model-a".into(),
                        reasoning_effort: None,
                        reason: crate::agent_runtime::AgentRequestReason::Initial,
                        series: series.clone(),
                        snapshot_reason: crate::agent_runtime::AgentRequestSnapshotReason::Initial,
                        system_prompt: "system".into(),
                        tool_schemas: Vec::new(),
                        attempt: 1,
                    },
                },
                AgentScopedPayload {
                    turn_id: Some("turn-1".into()),
                    step_id: Some("step-1".into()),
                    payload: AgentSessionEventPayload::RequestStart {
                        request_id: "request-1".into(),
                        header_request_id: "request-1".into(),
                        provider_id: "route-a".into(),
                        model: "model-a".into(),
                        reasoning_effort: None,
                        reason: crate::agent_runtime::AgentRequestReason::Initial,
                        series,
                        attempt: 1,
                    },
                },
                AgentScopedPayload {
                    turn_id: Some("turn-1".into()),
                    step_id: Some("step-1".into()),
                    payload: AgentSessionEventPayload::RequestStart {
                        request_id: "request-2".into(),
                        header_request_id: "request-1".into(),
                        provider_id: "route-a".into(),
                        model: "model-a".into(),
                        reasoning_effort: None,
                        reason: crate::agent_runtime::AgentRequestReason::Retry,
                        series: crate::agent_runtime::AgentRequestSeries {
                            series_id: "series-1".into(),
                            request_index: 1,
                            starts_series: false,
                        },
                        attempt: 2,
                    },
                },
            ],
        )
        .unwrap();
    let model_content = vec![crate::llm::types::ModelContentBlock::Reasoning {
        text: "display reasoning".into(),
        provider_item: None,
    }];
    let envelope = crate::llm::replay::prepare_envelope(
        crate::llm::registry::replay_codec("chat-completions").unwrap(),
        "request-2",
        &snapshot,
        &model_content,
        crate::llm::types::AdapterReplayCapture {
            response: serde_json::json!({"id":"private-response-id"}),
            blocks: vec![serde_json::json!({"reasoningDetails":[{
                "type":"reasoning.text", "text":"display reasoning",
                "signature":"private-reasoning-signature"
            }]})],
        },
    )
    .unwrap();
    let published = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&published);
    store
        .set_publisher(Arc::new(move |event| {
            observed.lock().unwrap().push(event.clone());
        }))
        .unwrap();
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::AssistantMessage {
                message_id: "assistant-1".into(),
                content: vec![AgentAssistantContentBlock::Reasoning {
                    text: "display reasoning".into(),
                    provider_item: None,
                }],
                usage: crate::agent_runtime::AgentTokenUsage::default(),
                stop_reason: crate::agent_runtime::AgentStopReason::Stop,
                interrupted: false,
                replay: Some(crate::agent_runtime::AgentStoredReplay::inline(envelope)),
            },
        )
        .unwrap();

    let raw = serde_json::to_string(&store.all_events("session-1").unwrap()).unwrap();
    assert!(raw.contains("private-response-id"));
    assert!(raw.contains("private-reasoning-signature"));
    let public = serde_json::to_string(
        &store
            .events_page(AgentSessionEventsRequest {
                session_id: "session-1".into(),
                cursor: None,
                limit: 100,
            })
            .unwrap(),
    )
    .unwrap();
    assert!(!public.contains("private-response-id"));
    assert!(!public.contains("private-reasoning-signature"));
    assert!(!public.contains("providerItem"));
    let public_event = store
        .events_page(AgentSessionEventsRequest {
            session_id: "session-1".into(),
            cursor: Some(7),
            limit: 1,
        })
        .unwrap()
        .events
        .into_iter()
        .next()
        .unwrap();
    assert_eq!(published.lock().unwrap().as_slice(), &[public_event]);

    let mut corrupt = store.all_events("session-1").unwrap();
    let replay = corrupt
        .iter_mut()
        .find_map(|event| match &mut event.payload {
            AgentSessionEventPayload::AssistantMessage {
                replay:
                    Some(crate::agent_runtime::AgentStoredReplay::Inline(
                        crate::llm::replay::ReplayEnvelopeV5::Prepared { blocks, .. },
                    )),
                ..
            } => Some(blocks),
            _ => None,
        });
    replay.unwrap()[0].content_hash = "0".repeat(64);
    assert!(validate_session_events(corrupt)
        .unwrap_err()
        .contains("REPLAY_BLOCK_MISMATCH"));
    let mut wrong_attempt = store.all_events("session-1").unwrap();
    if let Some(crate::agent_runtime::AgentStoredReplay::Inline(
        crate::llm::replay::ReplayEnvelopeV5::Prepared { source, .. },
    )) = wrong_attempt
        .iter_mut()
        .find_map(|event| match &mut event.payload {
            AgentSessionEventPayload::AssistantMessage { replay, .. } => replay.as_mut(),
            _ => None,
        })
    {
        source.request_id = "request-1".into();
    }
    assert!(validate_session_events(wrong_attempt)
        .unwrap_err()
        .contains("REPLAY_SOURCE_MISMATCH"));

    drop(store);
    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    let restarted_raw = restarted.all_events("session-1").unwrap();
    assert!(serde_json::to_string(&restarted_raw)
        .unwrap()
        .contains("private-reasoning-signature"));
    let surface = restarted.snapshot("session-1").unwrap().surface;
    let mut request = crate::llm::types::ModelRequest::from_surface(
        "request-2".into(),
        &surface,
        "system".into(),
        Vec::new(),
    );
    crate::llm::replay::project_history(
        crate::llm::registry::replay_codec("chat-completions").unwrap(),
        &mut request.messages,
        crate::llm::replay::ReplayTarget {
            route_id: "route-a",
            model_id: "model-a",
            replay_domain_id: "domain-a",
        },
    )
    .unwrap();
    assert!(serde_json::to_string(&request.messages)
        .unwrap()
        .contains("private-reasoning-signature"));
}

#[test]
fn request_starts_require_current_snapshots_and_contiguous_series() {
    let (_root, store) = configured();
    create(&store);
    let append = |value| {
        store.append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            serde_json::from_value(value).unwrap(),
        )
    };
    let mut start = serde_json::json!({
        "type": "request/start", "data": {
            "requestId": "request-1", "headerRequestId": "request-1",
            "providerId": "fake", "model": "fake", "reason": "initial", "attempt": 1,
            "series": { "seriesId": "series-1", "requestIndex": 0, "startsSeries": true }
        }
    });
    assert!(append(start.clone())
        .unwrap_err()
        .contains("recorded header snapshot"));
    let mut header = start.clone();
    header["type"] = "request/header".into();
    header["data"]
        .as_object_mut()
        .unwrap()
        .remove("headerRequestId");
    header["data"]["systemPrompt"] = "".into();
    header["data"]["toolSchemas"] = serde_json::json!([]);
    header["data"]["snapshotReason"] = "initial".into();
    let snapshot = crate::llm::runtime::RequestSnapshot::Prepared {
        route_id: "fake".into(),
        route_revision: 1,
        adapter_id: "chat-completions".into(),
        model_id: "fake".into(),
        catalog_version: 1,
        capabilities: crate::llm::catalog::fixture_definition(
            crate::llm::config::AiProviderKind::OpenAiCompatible,
            8192,
        ),
        endpoint_identity: "https://example.test/v1/chat/completions".into(),
        replay_domain_id: "domain".into(),
        reasoning_effort: None,
        output_tokens: 2048,
        retry_policy: Default::default(),
        timeouts: Default::default(),
        purpose: "step".into(),
        preparation_version: 1,
        projection_policy: "immutable-png-v1-strict".into(),
        content_hash: crate::llm::runtime::digest(b"request"),
        images: Vec::new(),
    };
    header["data"]["snapshot"] = serde_json::to_value(&snapshot).unwrap();
    header["data"]["snapshotDigest"] = snapshot.digest().into();
    append(header).unwrap();
    append(start.clone()).unwrap();
    assert!(append(start.clone())
        .unwrap_err()
        .contains("already committed"));
    start["data"]["requestId"] = "request-2".into();
    start["data"]["series"]["requestIndex"] = 1.into();
    start["data"]["series"]["startsSeries"] = false.into();
    start["data"]["headerRequestId"] = "missing".into();
    assert!(append(start.clone())
        .unwrap_err()
        .contains("current matching header"));
    start["data"]["headerRequestId"] = "request-1".into();
    start["data"]["model"] = "different-model".into();
    assert!(append(start.clone())
        .unwrap_err()
        .contains("current matching header"));
    start["data"]["model"] = "fake".into();
    start["data"]["series"]["requestIndex"] = 3.into();
    assert!(append(start.clone())
        .unwrap_err()
        .contains("not contiguous"));
    start["data"]["series"]["requestIndex"] = 1.into();
    append(start).unwrap();
}
fn target() -> AgentSessionTarget {
    AgentSessionTarget {
        kind: "local".into(),
        target_id: "target-1".into(),
        session_id: "terminal-1".into(),
        label: None,
        profile_id: None,
        host: None,
        port: None,
        username: None,
        cwd: Some("/tmp".into()),
        root_path: None,
        local_root: Some("/tmp".into()),
        source_root: None,
        remote_sandbox_required: None,
        local_sandbox_required: None,
    }
}

fn child_request() -> (CreateAgentSessionRequest, AgentSessionEventPayload) {
    let scope = super::super::AgentCapabilityScope {
        tool_names: vec!["read_file".into()],
        effects: vec![super::super::AgentSessionEffect::ReadOnly],
        target_ids: vec!["target-1".into()],
    };
    let budget = super::super::AgentSubagentBudget {
        max_steps_per_turn: Some(4),
        max_turns: 1,
        max_tool_calls: Some(8),
        max_tokens: Some(8_192),
        timeout_ms: 60_000,
    };
    let metadata = AgentSubagentSession {
        descriptor_id: "descriptor-1".into(),
        parent_task_id: "task-1".into(),
        role: super::super::AgentSubagentRole::Explorer,
        continuable: false,
        depth: 1,
        inheritance: super::super::AgentSubagentInheritance::Blank,
        capability_scope: scope.clone(),
        target_scope: vec![target()],
        budget: budget.clone(),
        provider: Some(super::super::AgentSubagentModel {
            route_id: "provider-1".into(),
            model_id: "test".into(),
            reasoning_effort: None,
            route_revision: Some(1),
        }),
    };
    (
        CreateAgentSessionRequest {
            session_id: "child-1".into(),
            task_id: "child-task-1".into(),
            goal: "inspect".into(),
            parent_session_id: Some("session-1".into()),
            continued_from_session_id: None,
            target: Some(target()),
            permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: Some(scope.clone()),
            subagent: Some(metadata),
        },
        AgentSessionEventPayload::SubagentDescriptor {
            descriptor_id: "descriptor-1".into(),
            child_session_id: "child-1".into(),
            parent_session_id: "session-1".into(),
            parent_task_id: "task-1".into(),
            role: super::super::AgentSubagentRole::Explorer,
            continuable: false,
            depth: 1,
            inheritance: super::super::AgentSubagentInheritance::Blank,
            capability_scope: scope,
            target_scope: vec![target()],
            budget,
        },
    )
}

#[test]
fn ordinary_subagent_without_frozen_model_is_rejected() {
    let (_root, store) = configured();
    let (mut request, _) = child_request();
    request.subagent.as_mut().unwrap().provider = None;
    assert_eq!(
        store.create(request).unwrap_err(),
        "subagent Session requires a frozen model"
    );
}

#[test]
fn child_token_budget_survives_reload_when_omitted_or_explicit() {
    for limit in [None, Some(1024), Some(4_000_000), Some(16_000_000)] {
        let (root, store) = configured();
        let (mut request, _) = child_request();
        request.subagent.as_mut().unwrap().budget.max_tokens = limit;
        let encoded = serde_json::to_value(&request).unwrap();
        assert_eq!(
            encoded["subagent"]["budget"].get("maxTokens").is_some(),
            limit.is_some()
        );
        let request: CreateAgentSessionRequest = serde_json::from_value(encoded).unwrap();
        store.create(request).unwrap();
        drop(store);
        let reloaded = AgentSessionStore::default();
        reloaded.configure(root.path().to_path_buf()).unwrap();
        assert_eq!(
            reloaded
                .snapshot("child-1")
                .unwrap()
                .header
                .subagent
                .unwrap()
                .budget
                .max_tokens,
            limit
        );
    }
    for limit in [0, 1023, 16_000_001] {
        let (_root, store) = configured();
        let (mut request, _) = child_request();
        request.subagent.as_mut().unwrap().budget.max_tokens = Some(limit);
        assert!(store
            .create(request)
            .unwrap_err()
            .contains("subagent execution budget is outside native bounds"));
        assert!(store.snapshot("child-1").is_err());
    }
}

#[test]
fn child_tool_budget_survives_reload_when_omitted_or_explicit() {
    for limit in [None, Some(1), Some(32), Some(4096)] {
        let (root, store) = configured();
        let (mut request, _) = child_request();
        request.subagent.as_mut().unwrap().budget.max_tool_calls = limit;
        let encoded = serde_json::to_value(&request).unwrap();
        assert_eq!(
            encoded["subagent"]["budget"].get("maxToolCalls").is_some(),
            limit.is_some()
        );
        let request = serde_json::from_value(encoded).unwrap();
        store.create(request).unwrap();
        drop(store);
        let reloaded = AgentSessionStore::default();
        reloaded.configure(root.path().to_path_buf()).unwrap();
        assert_eq!(
            reloaded
                .snapshot("child-1")
                .unwrap()
                .header
                .subagent
                .unwrap()
                .budget
                .max_tool_calls,
            limit
        );
    }
    for limit in [0, 4097] {
        let (_root, store) = configured();
        let (mut request, _) = child_request();
        request.subagent.as_mut().unwrap().budget.max_tool_calls = Some(limit);
        assert!(store
            .create(request)
            .unwrap_err()
            .contains("subagent execution budget is outside native bounds"));
        assert!(store.snapshot("child-1").is_err());
    }
}

#[test]
fn child_session_and_parent_descriptor_are_committed_together() {
    let (root, store) = configured();
    store
        .create(CreateAgentSessionRequest {
            session_id: "session-1".into(),
            task_id: "task-1".into(),
            goal: "parent".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(target()),
            permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    let before = store.snapshot("session-1").unwrap();
    let (mut request, mut descriptor) = child_request();
    let mut other_target = request.target.clone().unwrap();
    other_target.cwd = Some(
        root.path()
            .join("another-workspace")
            .to_string_lossy()
            .into_owned(),
    );
    request.target = Some(other_target.clone());
    request.subagent.as_mut().unwrap().target_scope = vec![other_target.clone()];
    if let AgentSessionEventPayload::SubagentDescriptor { target_scope, .. } = &mut descriptor {
        *target_scope = vec![other_target];
    }
    assert!(store
        .create_child_with_descriptor("session-1", request, descriptor)
        .unwrap_err()
        .contains("target scope drifted"));
    assert_eq!(store.snapshot("session-1").unwrap(), before);
    assert!(store.snapshot("child-1").is_err());

    let path = log_path(&root);
    let saved = path.with_extension("saved");
    fs::rename(&path, &saved).unwrap();
    fs::create_dir(&path).unwrap();
    let (request, descriptor) = child_request();
    assert!(store
        .create_child_with_descriptor("session-1", request, descriptor)
        .is_err());
    assert_eq!(store.snapshot("session-1").unwrap(), before);
    assert!(store.snapshot("child-1").is_err());
    assert!(!path.with_file_name("child-1.jsonl").exists());
    fs::remove_dir(&path).unwrap();
    fs::rename(&saved, &path).unwrap();
    assert_cached_log_usage(&store);

    let (request, descriptor) = child_request();
    store
        .create_child_with_descriptor("session-1", request, descriptor)
        .unwrap();
    assert_cached_log_usage(&store);
    assert_eq!(
        store
            .snapshot("child-1")
            .unwrap()
            .header
            .parent_session_id
            .as_deref(),
        Some("session-1")
    );
    assert!(store
            .all_events("session-1")
            .unwrap()
            .iter()
            .any(|event| matches!(event.payload, AgentSessionEventPayload::SubagentDescriptor { ref child_session_id, .. } if child_session_id == "child-1")));
}

#[test]
fn assistant_deployment_answer_survives_commit_and_reload() {
    let (root, store) = configured();
    create(&store);
    let snapshot = begin_prepared_request(&store);
    let answer = "部署 Node 应用：\n```yaml\npassword: ${{ secrets.SSH_PASSWORD }}\nscript: npm ci && npm start\n```\n检查服务状态。\n临时配置 password=deployment-password";
    let expected = answer.replace("password=deployment-password", "password=[REDACTED]");
    let model_content = vec![crate::llm::types::ModelContentBlock::Text {
        text: answer.into(),
    }];
    let model_content = crate::llm::replay::committed_model_content(&model_content).unwrap();
    let crate::llm::types::ModelContentBlock::Text { text } = &model_content[0] else {
        panic!("expected a text answer");
    };
    assert_eq!(text, &expected);
    let envelope = crate::llm::replay::prepare_envelope(
        crate::llm::registry::replay_codec("chat-completions").unwrap(),
        "request-1",
        &snapshot,
        &model_content,
        crate::llm::types::AdapterReplayCapture {
            response: serde_json::json!({}),
            blocks: vec![serde_json::json!({})],
        },
    )
    .unwrap();
    let published = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&published);
    store
        .set_publisher(Arc::new(move |event| {
            observed.lock().unwrap().push(event.clone());
        }))
        .unwrap();
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::AssistantMessage {
                message_id: "deployment-answer".into(),
                content: vec![AgentAssistantContentBlock::Text { text: text.clone() }],
                usage: crate::agent_runtime::AgentTokenUsage::default(),
                stop_reason: crate::agent_runtime::AgentStopReason::Stop,
                interrupted: false,
                replay: Some(crate::agent_runtime::AgentStoredReplay::inline(envelope)),
            },
        )
        .unwrap();
    let assert_answer = |events: &[AgentSessionEvent]| {
        let content = events
            .iter()
            .find_map(|event| match &event.payload {
                AgentSessionEventPayload::AssistantMessage { content, .. } => Some(content),
                _ => None,
            })
            .expect("committed assistant answer");
        assert_eq!(
            content,
            &vec![AgentAssistantContentBlock::Text {
                text: expected.clone()
            }]
        );
    };
    assert_answer(&published.lock().unwrap());
    assert!(!fs::read_to_string(log_path(&root))
        .unwrap()
        .contains("deployment-password"));
    let recovered = AgentSessionStore::default();
    recovered.configure(root.path().to_path_buf()).unwrap();
    assert_answer(&recovered.all_events("session-1").unwrap());
}

#[test]
fn append_is_durable_sequential_redacted_and_published_after_commit() {
    let (root, store) = configured();
    let published = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&published);
    store
        .set_publisher(Arc::new(move |event| {
            observed.lock().unwrap().push(event.clone());
        }))
        .unwrap();
    create(&store);
    let snapshot = store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("message-1", "Authorization: Bearer plaintext-secret"),
        )
        .unwrap();
    assert_eq!(snapshot.event_count, 3);
    assert_eq!(
        snapshot.inbox.next_turn[0].content,
        "Authorization: [REDACTED]"
    );
    assert_eq!(published.lock().unwrap().len(), 3);

    let recovered = AgentSessionStore::default();
    recovered.configure(root.path().to_path_buf()).unwrap();
    let page = recovered
        .events_page(AgentSessionEventsRequest {
            session_id: "session-1".into(),
            cursor: None,
            limit: 10,
        })
        .unwrap();
    assert_eq!(
        page.events
            .iter()
            .map(|event| event.seq)
            .collect::<Vec<_>>(),
        vec![0, 1, 2]
    );
    let encoded = fs::read_to_string(log_path(&root)).unwrap();
    assert!(!encoded.contains("plaintext-secret"));
    assert!(encoded.contains("\"taskId\""));
    assert!(encoded.contains("\"messageId\""));
}

#[test]
fn create_redacts_sensitive_goal_and_remains_idempotent_across_reopen() {
    let (root, store) = configured();
    let request = CreateAgentSessionRequest {
        session_id: "session-1".into(),
        task_id: "task-1".into(),
        goal: "Set TEST_API_KEY=sk-test-1234567890abcdef1234567890 and print env".into(),
        parent_session_id: None,
        continued_from_session_id: None,
        target: None,
        permission_mode: None,
        execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
        success_criteria: vec!["Confirm TEST_API_KEY=sk-test-1234567890abcdef1234567890".into()],
        capability_scope: None,
        subagent: None,
    };

    let created = store.create(request.clone()).unwrap();
    assert_eq!(
        created.header.goal,
        "Set TEST_API_KEY=[REDACTED] and print env"
    );
    assert_eq!(
        created.header.success_criteria,
        vec!["Confirm TEST_API_KEY=[REDACTED]"]
    );
    assert_eq!(store.create(request).unwrap(), created);

    let encoded = fs::read_to_string(log_path(&root)).unwrap();
    assert!(!encoded.contains("sk-test-1234567890abcdef1234567890"));

    let recovered = AgentSessionStore::default();
    recovered.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(recovered.snapshot("session-1").unwrap(), created);
}

#[test]
fn committed_event_backfill_uses_exclusive_after_seq() {
    let (_root, store) = configured();
    create(&store);
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("message-1", "inspect"),
        )
        .unwrap();
    let page = store
        .committed_events_page(AgentCommittedEventsRequest {
            session_id: "session-1".into(),
            after_seq: Some(1),
            before_seq: None,
            tail: None,
            limit: 16,
        })
        .unwrap();
    assert_eq!(
        page.events
            .iter()
            .map(|event| event.seq)
            .collect::<Vec<_>>(),
        vec![2]
    );
}

#[test]
fn committed_events_tail_and_before_seq_paginate_contiguously_on_turn_boundaries() {
    let (_root, store) = configured();
    create(&store);
    for turn in 0..8 {
        let turn_id = format!("turn-{turn}");
        store
            .append(
                "session-1",
                Some(turn_id.clone()),
                None,
                AgentSessionEventPayload::TurnStart,
            )
            .unwrap();
        store
            .append(
                "session-1",
                Some(turn_id.clone()),
                Some(format!("step-{turn}")),
                AgentSessionEventPayload::UserMessage {
                    message: message(&format!("msg-{turn}"), &format!("question {turn}")),
                },
            )
            .unwrap();
        store
            .append(
                "session-1",
                Some(turn_id.clone()),
                None,
                AgentSessionEventPayload::TurnEnd {
                    reason: "completed".into(),
                },
            )
            .unwrap();
    }
    let all = store.all_events("session-1").unwrap();
    assert_eq!(all.len(), 26);

    // Reject conflicting cursor modes.
    assert!(store
        .committed_events_page(AgentCommittedEventsRequest {
            session_id: "session-1".into(),
            after_seq: Some(0),
            before_seq: Some(10),
            tail: None,
            limit: 8,
        })
        .is_err());

    let tail = store
        .committed_events_page(AgentCommittedEventsRequest {
            session_id: "session-1".into(),
            after_seq: None,
            before_seq: None,
            tail: Some(true),
            limit: 10,
        })
        .unwrap();
    assert!(tail.events.len() <= 10);
    assert!(matches!(
        tail.events[0].payload,
        AgentSessionEventPayload::TurnStart
    ));
    assert_eq!(tail.next_cursor, None);
    assert_eq!(tail.prev_cursor, Some(tail.events[0].seq));

    let mut assembled = tail.events;
    let mut cursor = tail.prev_cursor;
    while let Some(before) = cursor {
        let older = store
            .committed_events_page(AgentCommittedEventsRequest {
                session_id: "session-1".into(),
                after_seq: None,
                before_seq: Some(before),
                tail: None,
                limit: 10,
            })
            .unwrap();
        assert!(!older.events.is_empty());
        assert_eq!(older.events.last().unwrap().seq + 1, assembled[0].seq);
        let mut combined = older.events;
        combined.extend(assembled);
        assembled = combined;
        cursor = older.prev_cursor;
    }
    assert_eq!(assembled, all);
}

#[test]
fn committed_events_tail_falls_back_to_seq_zero_without_deadlock_when_session_has_rewind() {
    let (_root, store) = configured();
    create(&store);
    for turn in 0..6 {
        let turn_id = format!("turn-{turn}");
        store
            .append(
                "session-1",
                Some(turn_id.clone()),
                None,
                AgentSessionEventPayload::TurnStart,
            )
            .unwrap();
        store
            .append(
                "session-1",
                Some(turn_id.clone()),
                Some(format!("step-{turn}")),
                AgentSessionEventPayload::UserMessage {
                    message: message(&format!("msg-{turn}"), &format!("question {turn}")),
                },
            )
            .unwrap();
        store
            .append(
                "session-1",
                Some(turn_id.clone()),
                None,
                AgentSessionEventPayload::TurnEnd {
                    reason: "completed".into(),
                },
            )
            .unwrap();
    }
    store
        .append(
            "session-1",
            None,
            None,
            AgentSessionEventPayload::SessionRewound {
                rewind_id: "rewind-1".into(),
                keep_through_seq: 7,
                target_message_seq: 9,
                target_message_id: "msg-2".into(),
                target_turn_id: Some("turn-2".into()),
                surface_generation: 1,
                file_rollback: None,
                unreverted_side_effect_count: 0,
            },
        )
        .unwrap();

    let page = store
        .committed_events_page(AgentCommittedEventsRequest {
            session_id: "session-1".into(),
            after_seq: None,
            before_seq: None,
            tail: Some(true),
            limit: 8,
        })
        .unwrap();
    assert_eq!(page.events.len(), 8);
    assert_eq!(page.events[0].seq, 0);
    assert_eq!(page.prev_cursor, None);
    assert_eq!(page.next_cursor, Some(8));
}

#[test]
fn ended_logs_archive_as_read_only_and_reload_from_the_archive_root() {
    let (root, store) = configured();
    create(&store);
    store.cancel("session-1").unwrap();
    let archived = store.archive("session-1").unwrap();
    assert!(archived.archived);
    assert!(!log_path(&root).exists());
    assert!(root.path().join("agent/archives/session-1.jsonl").is_file());
    assert!(store
        .append(
            "session-1",
            None,
            None,
            AgentSessionEventPayload::TaskEvidence {
                evidence_id: "late".into(),
                kind: "invalid".into(),
                summary: "must not append".into(),
            },
        )
        .is_err());

    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    assert!(restarted.snapshot("session-1").unwrap().archived);
}

#[test]
fn only_archived_logs_can_be_permanently_deleted() {
    let (root, store) = configured();
    create(&store);
    assert_eq!(
        store.delete_archived("session-1").unwrap_err(),
        "only an archived Agent Session can be deleted"
    );
    assert!(log_path(&root).is_file());

    store.cancel("session-1").unwrap();
    store.archive("session-1").unwrap();
    let archived_path = root.path().join("agent/archives/session-1.jsonl");
    assert!(archived_path.is_file());

    store.delete_archived("session-1").unwrap();
    assert!(!archived_path.exists());
    assert!(store.snapshot("session-1").is_err());

    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    assert!(restarted.snapshot("session-1").is_err());
}

#[test]
fn versioned_directories_are_ignored_without_migration_or_compatibility_reads() {
    let (source_root, source) = configured();
    create(&source);
    let root = tempfile::tempdir().unwrap();
    let previous_root = root.path().join("agent/sessions-v5");
    fs::create_dir_all(&previous_root).unwrap();
    let previous_path = previous_root.join("session-1.jsonl");
    let sentinel = fs::read(log_path(&source_root)).unwrap();
    fs::write(&previous_path, &sentinel).unwrap();

    let store = AgentSessionStore::default();
    store.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(fs::read(&previous_path).unwrap(), sentinel);
    assert!(store.snapshot("session-1").is_err());
    assert!(root.path().join("agent/sessions").is_dir());
}

#[test]
fn restart_preserves_fifo_claims_and_message_id_tombstones() {
    let (root, store) = configured();
    create(&store);
    for id in ["turn-1", "turn-2"] {
        store
            .enqueue("session-1", AgentInboxLane::NextTurn, message(id, id))
            .unwrap();
    }
    for id in ["step-1", "step-2"] {
        store
            .enqueue("session-1", AgentInboxLane::NextStep, message(id, id))
            .unwrap();
    }
    assert_eq!(
        store.claim_turn("session-1").unwrap()[0].message_id,
        "turn-1"
    );
    assert_eq!(store.claim_step("session-1").unwrap().len(), 2);

    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        restarted.snapshot("session-1").unwrap().inbox.next_turn[0].message_id,
        "turn-2"
    );
    assert!(restarted
        .enqueue(
            "session-1",
            AgentInboxLane::NextStep,
            message("turn-1", "reuse")
        )
        .is_err());
}

#[test]
fn append_failure_does_not_update_memory_or_publish() {
    let (root, store) = configured();
    create(&store);
    let published = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&published);
    store
        .set_publisher(Arc::new(move |event| {
            observed.lock().unwrap().push(event.clone());
        }))
        .unwrap();
    let path = log_path(&root);
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();

    assert!(store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("message-failed", "must not appear"),
        )
        .is_err());
    let snapshot = store.snapshot("session-1").unwrap();
    assert_eq!(snapshot.event_count, 2);
    assert!(snapshot.inbox.next_turn.is_empty());
    assert!(published.lock().unwrap().is_empty());
}

#[test]
fn preparation_failure_claim_rejects_changed_input_and_survives_restart() {
    for mutation in [
        AgentInboxMutation::Remove {
            item_id: "turn-a".into(),
        },
        AgentInboxMutation::Update {
            item_id: "turn-a".into(),
            content: "edited question".into(),
        },
        AgentInboxMutation::Reorder {
            lane: AgentInboxLane::NextTurn,
            ordered_item_ids: vec!["turn-b".into(), "turn-a".into()],
        },
    ] {
        let (root, store) = configured();
        create(&store);
        store
            .enqueue(
                "session-1",
                AgentInboxLane::NextTurn,
                message("prior-input", "prior question"),
            )
            .unwrap();
        store
            .begin_turn_step("session-1", "prior-turn".into(), "prior-step".into())
            .unwrap();
        store
            .append(
                "session-1",
                Some("prior-turn".into()),
                Some("prior-step".into()),
                AgentSessionEventPayload::StepEnd {
                    reason: "completed".into(),
                },
            )
            .unwrap();
        store
            .append(
                "session-1",
                Some("prior-turn".into()),
                None,
                AgentSessionEventPayload::TurnEnd {
                    reason: "completed".into(),
                },
            )
            .unwrap();
        let boundary = store.all_events("session-1").unwrap().last().unwrap().seq;
        let original = message("turn-a", "original question");
        store
            .enqueue("session-1", AgentInboxLane::NextTurn, original.clone())
            .unwrap();
        store
            .enqueue(
                "session-1",
                AgentInboxLane::NextTurn,
                message("turn-b", "next question"),
            )
            .unwrap();
        let artifacts = super::super::AgentArtifactStore::default();
        artifacts.configure(root.path()).unwrap();
        let artifact = artifacts
            .store_json(
                "session-1",
                "compaction-attempt",
                "Preparation input",
                &serde_json::json!({"inputMessageId": original.message_id}),
            )
            .unwrap();
        store
            .append(
                "session-1",
                Some("failed-turn".into()),
                Some("failed-step".into()),
                AgentSessionEventPayload::ContextArtifact {
                    artifact_id: artifact.artifact_id.clone(),
                    kind: artifact.kind,
                    title: artifact.title,
                    size_bytes: Some(artifact.size_bytes),
                    media_type: Some(artifact.media_type),
                    sha256: Some(artifact.sha256),
                    sensitivity: Some(artifact.sensitivity),
                },
            )
            .unwrap();
        store
            .append(
                "session-1",
                Some("failed-turn".into()),
                Some("failed-step".into()),
                AgentSessionEventPayload::CompactionStart {
                    reason: "budgetThreshold".into(),
                    compaction_id: "cmp-failed-1".into(),
                },
            )
            .unwrap();
        store
            .append(
                "session-1",
                Some("failed-turn".into()),
                Some("failed-step".into()),
                AgentSessionEventPayload::CompactionEnd {
                    surface_generation: 1,
                    replaced_through_seq: boundary,
                    status: super::super::AgentCompactionStatus::Failed,
                    compaction_id: "cmp-failed-1".into(),
                    duration_ms: None,
                    reason: None,
                    post_compaction_context: None,
                },
            )
            .unwrap();
        let before = store.snapshot("session-1").unwrap();
        store
            .mutate_inbox(AgentInboxMutationInput {
                session_id: "session-1".into(),
                expected_revision: before.event_count,
                client_operation_id: "change-during-preparation".into(),
                mutation,
            })
            .unwrap();
        let changed = store.snapshot("session-1").unwrap();
        assert!(store
            .begin_turn_step_checked(
                "session-1",
                "failed-turn".into(),
                "failed-step".into(),
                Some(&[original]),
            )
            .unwrap()
            .is_none());
        assert_eq!(store.snapshot("session-1").unwrap(), changed);
        store
            .abandon_step_preparation(
                "session-1",
                "failed-turn",
                "failed-step",
                vec!["turn-a".into()],
                "inputChanged",
            )
            .unwrap();
        let abandoned = store.snapshot("session-1").unwrap();
        assert_eq!(abandoned.inbox, changed.inbox);
        assert_eq!(abandoned.surface, changed.surface);
        assert!(
            matches!(store.all_events("session-1").unwrap().last().unwrap().payload,
                AgentSessionEventPayload::StepPreparationAbandoned { ref input_message_ids, ref reason }
                    if input_message_ids == &["turn-a"] && reason == "inputChanged"
            )
        );
        store
            .abandon_step_preparation(
                "session-1",
                "failed-turn",
                "failed-step",
                vec!["turn-a".into()],
                "inputChanged",
            )
            .unwrap();
        assert_eq!(store.snapshot("session-1").unwrap(), abandoned);
        let restarted = AgentSessionStore::default();
        restarted.configure(root.path().to_path_buf()).unwrap();
        assert_eq!(restarted.snapshot("session-1").unwrap(), abandoned);
        assert!(restarted
            .all_events("session-1")
            .unwrap()
            .iter()
            .any(|event| matches!(
                &event.payload, AgentSessionEventPayload::ContextArtifact { artifact_id, .. }
                    if artifact_id == &artifact.artifact_id
            )));
        let current = changed.inbox.next_turn[0].clone();
        assert!(restarted
            .begin_turn_step_checked(
                "session-1",
                "current-turn".into(),
                "current-step".into(),
                Some(std::slice::from_ref(&current)),
            )
            .unwrap()
            .is_some());
        let events = restarted.all_events("session-1").unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    &event.payload, AgentSessionEventPayload::UserMessage { message }
                        if message == &current
                ))
                .count(),
            1
        );
    }
}

#[test]
fn inbox_update_remove_and_reorder_commit_with_expected_revision() {
    let (root, store) = configured();
    create(&store);
    for (id, lane) in [
        ("turn-a", AgentInboxLane::NextTurn),
        ("turn-b", AgentInboxLane::NextTurn),
        ("step-a", AgentInboxLane::NextStep),
    ] {
        store.enqueue("session-1", lane, message(id, id)).unwrap();
    }

    let reordered = store
        .mutate_inbox(AgentInboxMutationInput {
            session_id: "session-1".into(),
            expected_revision: 5,
            client_operation_id: "reorder-1".into(),
            mutation: AgentInboxMutation::Reorder {
                lane: AgentInboxLane::NextTurn,
                ordered_item_ids: vec!["turn-b".into(), "turn-a".into()],
            },
        })
        .unwrap();
    assert_eq!(reordered.event_count, 6);
    assert_eq!(reordered.inbox.next_turn[0].message_id, "turn-b");

    let updated = store
        .mutate_inbox(AgentInboxMutationInput {
            session_id: "session-1".into(),
            expected_revision: 6,
            client_operation_id: "update-1".into(),
            mutation: AgentInboxMutation::Update {
                item_id: "turn-b".into(),
                content: "updated text".into(),
            },
        })
        .unwrap();
    assert_eq!(updated.inbox.next_turn[0].content, "updated text");

    let removed = store
        .mutate_inbox(AgentInboxMutationInput {
            session_id: "session-1".into(),
            expected_revision: 7,
            client_operation_id: "remove-1".into(),
            mutation: AgentInboxMutation::Remove {
                item_id: "turn-a".into(),
            },
        })
        .unwrap();
    assert_eq!(removed.event_count, 8);
    assert_eq!(removed.inbox.next_turn.len(), 1);
    assert_eq!(removed.inbox.next_step[0].message_id, "step-a");
    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    let replayed = restarted.snapshot("session-1").unwrap();
    assert_eq!(replayed.inbox.next_turn[0].message_id, "turn-b");
    assert_eq!(replayed.inbox.next_turn[0].content, "updated text");
}

#[test]
fn inbox_mutation_receipts_match_all_payloads_after_restart_and_termination() {
    let mutations = [
        AgentInboxMutation::Resume {
            item_id: "paused".into(),
        },
        AgentInboxMutation::Steer {
            item_id: "queued".into(),
        },
        AgentInboxMutation::Update {
            item_id: "queued".into(),
            content: "updated text".into(),
        },
        AgentInboxMutation::Remove {
            item_id: "queued".into(),
        },
        AgentInboxMutation::Reorder {
            lane: AgentInboxLane::NextTurn,
            ordered_item_ids: vec!["paused".into(), "queued".into()],
        },
    ];
    for mutation in &mutations {
        let (root, store) = running_steer_store();
        store
            .enqueue_submission(
                "session-1",
                AgentInboxLane::NextTurn,
                message("paused", "paused input"),
                true,
                None,
            )
            .unwrap();
        let input = AgentInboxMutationInput {
            session_id: "session-1".into(),
            expected_revision: store.snapshot("session-1").unwrap().event_count,
            client_operation_id: "durable-operation".into(),
            mutation: mutation.clone(),
        };
        let accepted = store.mutate_inbox(input.clone()).unwrap();
        assert_eq!(accepted.event_count, input.expected_revision + 1);
        assert_eq!(store.mutate_inbox(input.clone()).unwrap(), accepted);
        store.claim_step("session-1").unwrap();
        store.claim_turn("session-1").unwrap();
        store.cancel("session-1").unwrap();
        store.archive("session-1").unwrap();
        let saved = store.snapshot("session-1").unwrap();
        let restored = AgentSessionStore::default();
        restored.configure(root.path().to_path_buf()).unwrap();
        let published = Arc::new(Mutex::new(Vec::new()));
        let observed = Arc::clone(&published);
        restored
            .set_publisher(Arc::new(move |event| {
                observed.lock().unwrap().push(event.clone());
            }))
            .unwrap();
        assert_eq!(
            restored
                .mutate_inbox_with_driver(input.clone(), false)
                .unwrap(),
            saved
        );
        let conflicts = mutations.iter().cloned().chain([
            AgentInboxMutation::Resume {
                item_id: "other".into(),
            },
            AgentInboxMutation::Steer {
                item_id: "other".into(),
            },
            AgentInboxMutation::Update {
                item_id: "other".into(),
                content: "updated text".into(),
            },
            AgentInboxMutation::Update {
                item_id: "queued".into(),
                content: "different text".into(),
            },
            AgentInboxMutation::Remove {
                item_id: "other".into(),
            },
            AgentInboxMutation::Reorder {
                lane: AgentInboxLane::NextStep,
                ordered_item_ids: vec!["paused".into(), "queued".into()],
            },
            AgentInboxMutation::Reorder {
                lane: AgentInboxLane::NextTurn,
                ordered_item_ids: vec!["queued".into(), "paused".into()],
            },
            AgentInboxMutation::Reorder {
                lane: AgentInboxLane::NextTurn,
                ordered_item_ids: vec!["queued".into()],
            },
        ]);
        for conflict in conflicts.filter(|candidate| candidate != mutation) {
            let mut retry = input.clone();
            retry.mutation = conflict;
            assert!(restored
                .mutate_inbox_with_driver(retry, false)
                .unwrap_err()
                .contains("client operation id was already committed with a different payload"));
        }
        let mut fresh = input;
        fresh.client_operation_id = "new-operation".into();
        assert!(restored
            .mutate_inbox(fresh)
            .unwrap_err()
            .contains("archived"));
        assert_eq!(restored.snapshot("session-1").unwrap(), saved);
        assert!(published.lock().unwrap().is_empty());
    }
}

#[test]
fn inbox_sensitive_content_receipts_match_raw_input_across_restart_and_consumption() {
    let (root, store) = configured();
    create(&store);
    let secret = "Authorization: Bearer plaintext-secret";
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("queued", secret),
        )
        .unwrap();
    let input = AgentInboxMutationInput {
        session_id: "session-1".into(),
        expected_revision: store.snapshot("session-1").unwrap().event_count,
        client_operation_id: "update-secret".into(),
        mutation: AgentInboxMutation::Update {
            item_id: "queued".into(),
            content: secret.into(),
        },
    };
    let accepted = store.mutate_inbox(input.clone()).unwrap();
    let persisted = accepted.inbox.next_turn[0].content.clone();
    assert_eq!(persisted, "Authorization: [REDACTED]");
    assert_eq!(store.mutate_inbox(input.clone()).unwrap(), accepted);
    assert_eq!(
        store
            .enqueue(
                "session-1",
                AgentInboxLane::NextTurn,
                message("queued", secret)
            )
            .unwrap(),
        accepted
    );
    store.claim("session-1", AgentInboxLane::NextTurn).unwrap();
    store.cancel("session-1").unwrap();
    let saved = store.snapshot("session-1").unwrap();
    drop(store);
    let restored = AgentSessionStore::default();
    restored.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(restored.mutate_inbox(input.clone()).unwrap(), saved);
    assert_eq!(
        restored
            .enqueue(
                "session-1",
                AgentInboxLane::NextTurn,
                message("queued", secret)
            )
            .unwrap(),
        saved
    );
    for content in ["Authorization: Bearer different-secret", persisted.as_str()] {
        let mut retry = input.clone();
        retry.mutation = AgentInboxMutation::Update {
            item_id: "queued".into(),
            content: content.into(),
        };
        assert!(restored
            .mutate_inbox(retry)
            .unwrap_err()
            .contains("different payload"));
        assert!(restored
            .enqueue(
                "session-1",
                AgentInboxLane::NextTurn,
                message("queued", content),
            )
            .unwrap_err()
            .contains("different payload"));
    }
    let mut other_item = input.clone();
    other_item.mutation = AgentInboxMutation::Update {
        item_id: "another-item".into(),
        content: secret.into(),
    };
    assert!(restored
        .mutate_inbox(other_item)
        .unwrap_err()
        .contains("different payload"));
    assert_eq!(restored.snapshot("session-1").unwrap(), saved);
    assert!(!fs::read_to_string(log_path(&root))
        .unwrap()
        .contains("plaintext-secret"));
}

#[test]
fn inbox_legacy_update_receipts_keep_exact_content_matching_without_a_fingerprint() {
    let (root, store) = configured();
    create(&store);
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("queued", "original"),
        )
        .unwrap();
    let revision = store.snapshot("session-1").unwrap().event_count;
    store
        .append(
            "session-1",
            None,
            None,
            AgentSessionEventPayload::InboxItemUpdated {
                item_id: "queued".into(),
                lane: AgentInboxLane::NextTurn,
                content: "legacy update".into(),
                content_fingerprint: None,
                images: None,
                image_edit_fingerprint: None,
                previous_revision: revision,
                client_operation_id: "legacy-update".into(),
            },
        )
        .unwrap();
    let saved = store.snapshot("session-1").unwrap();
    drop(store);
    let restored = AgentSessionStore::default();
    restored.configure(root.path().to_path_buf()).unwrap();
    let mut input = AgentInboxMutationInput {
        session_id: "session-1".into(),
        expected_revision: revision,
        client_operation_id: "legacy-update".into(),
        mutation: AgentInboxMutation::Update {
            item_id: "queued".into(),
            content: "legacy update".into(),
        },
    };
    assert_eq!(restored.mutate_inbox(input.clone()).unwrap(), saved);
    input.mutation = AgentInboxMutation::Update {
        item_id: "queued".into(),
        content: "different update".into(),
    };
    assert!(restored
        .mutate_inbox(input)
        .unwrap_err()
        .contains("different payload"));
}

#[test]
fn inbox_mutations_reject_conflicts_claimed_missing_and_terminal_items() {
    let (_root, store) = configured();
    create(&store);
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("turn-a", "queued"),
        )
        .unwrap();

    let conflict = store
        .mutate_inbox(AgentInboxMutationInput {
            session_id: "session-1".into(),
            expected_revision: 2,
            client_operation_id: "conflict-1".into(),
            mutation: AgentInboxMutation::Remove {
                item_id: "turn-a".into(),
            },
        })
        .unwrap_err();
    assert!(conflict.contains("current revision 3"));

    store.claim_turn("session-1").unwrap();
    let claimed_revision = store.snapshot("session-1").unwrap().event_count;
    assert!(store
        .mutate_inbox(AgentInboxMutationInput {
            session_id: "session-1".into(),
            expected_revision: claimed_revision,
            client_operation_id: "claimed-1".into(),
            mutation: AgentInboxMutation::Update {
                item_id: "turn-a".into(),
                content: "late".into(),
            },
        })
        .unwrap_err()
        .contains("no longer queued"));
    assert!(store
        .mutate_inbox(AgentInboxMutationInput {
            session_id: "session-1".into(),
            expected_revision: claimed_revision,
            client_operation_id: "missing-1".into(),
            mutation: AgentInboxMutation::Remove {
                item_id: "missing".into(),
            },
        })
        .unwrap_err()
        .contains("not found"));

    store.cancel("session-1").unwrap();
    let terminal_revision = store.snapshot("session-1").unwrap().event_count;
    assert!(store
        .mutate_inbox(AgentInboxMutationInput {
            session_id: "session-1".into(),
            expected_revision: terminal_revision,
            client_operation_id: "terminal-1".into(),
            mutation: AgentInboxMutation::Reorder {
                lane: AgentInboxLane::NextTurn,
                ordered_item_ids: Vec::new(),
            },
        })
        .unwrap_err()
        .contains("terminal"));
    assert!(store
        .rename(AgentSessionRenameInput {
            session_id: "session-1".into(),
            expected_revision: terminal_revision,
            client_operation_id: "rename-terminal".into(),
            title: "Too late".into(),
        })
        .unwrap_err()
        .contains("terminal"));
}

#[test]
fn mutation_persistence_failure_keeps_snapshot_and_publish_unchanged() {
    let (root, store) = configured();
    create(&store);
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("turn-a", "before"),
        )
        .unwrap();
    let published = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&published);
    store
        .set_publisher(Arc::new(move |event| {
            observed.lock().unwrap().push(event.clone());
        }))
        .unwrap();
    let path = log_path(&root);
    fs::rename(&path, path.with_extension("saved")).unwrap();
    fs::create_dir(&path).unwrap();

    assert!(store
        .mutate_inbox(AgentInboxMutationInput {
            session_id: "session-1".into(),
            expected_revision: 3,
            client_operation_id: "update-failed".into(),
            mutation: AgentInboxMutation::Update {
                item_id: "turn-a".into(),
                content: "after".into(),
            },
        })
        .is_err());
    let snapshot = store.snapshot("session-1").unwrap();
    assert_eq!(snapshot.event_count, 3);
    assert_eq!(snapshot.inbox.next_turn[0].content, "before");
    assert!(published.lock().unwrap().is_empty());
}

#[test]
fn mutation_publish_observes_the_already_committed_log() {
    let (root, store) = configured();
    create(&store);
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("turn-a", "before"),
        )
        .unwrap();
    let observed = Arc::new(Mutex::new(false));
    let callback_observed = Arc::clone(&observed);
    let path = log_path(&root);
    store
        .set_publisher(Arc::new(move |event| {
            if matches!(
                event.payload,
                AgentSessionEventPayload::InboxItemUpdated { .. }
            ) {
                let encoded = fs::read_to_string(&path).unwrap();
                *callback_observed.lock().unwrap() = encoded.contains("update-committed");
            }
        }))
        .unwrap();
    store
        .mutate_inbox(AgentInboxMutationInput {
            session_id: "session-1".into(),
            expected_revision: 3,
            client_operation_id: "update-committed".into(),
            mutation: AgentInboxMutation::Update {
                item_id: "turn-a".into(),
                content: "after".into(),
            },
        })
        .unwrap();
    assert!(*observed.lock().unwrap());
}

#[test]
fn client_submission_ids_are_idempotent_per_session_and_survive_restart() {
    let (root, store) = configured();
    create(&store);
    assert!(!store.has_submission("session-1", "submission-1").unwrap());
    let first = store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("submission-1", "inspect"),
        )
        .unwrap();
    let retry = store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("submission-1", "inspect"),
        )
        .unwrap();
    assert_eq!(retry.event_count, first.event_count);
    assert!(store.has_submission("session-1", "submission-1").unwrap());
    assert!(!store.has_submission("session-1", "not-admitted").unwrap());
    assert!(store
        .has_submission("missing-session", "submission-1")
        .is_err());
    assert!(store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("submission-1", "different"),
        )
        .is_err());

    store
        .create(CreateAgentSessionRequest {
            session_id: "session-2".into(),
            task_id: "task-2".into(),
            goal: "Other".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: None,
            permission_mode: None,
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    assert_eq!(
        store
            .enqueue(
                "session-2",
                AgentInboxLane::NextTurn,
                message("submission-1", "independent"),
            )
            .unwrap()
            .inbox
            .next_turn
            .len(),
        1
    );

    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    let recovered = restarted.snapshot("session-1").unwrap();
    assert!(restarted
        .has_submission("session-1", "submission-1")
        .unwrap());
    assert_eq!(
        recovered.inbox.next_turn[0].client_submission_id.as_deref(),
        Some("submission-1")
    );
    assert_eq!(
        restarted
            .enqueue(
                "session-1",
                AgentInboxLane::NextTurn,
                message("submission-1", "inspect"),
            )
            .unwrap()
            .event_count,
        recovered.event_count
    );
    restarted
        .claim("session-1", AgentInboxLane::NextTurn)
        .unwrap();
    assert!(restarted
        .snapshot("session-1")
        .unwrap()
        .inbox
        .next_turn
        .is_empty());
    assert!(restarted
        .has_submission("session-1", "submission-1")
        .unwrap());
}

#[test]
fn rename_is_durable_and_task_goal_cannot_override_the_manual_title() {
    let (root, store) = configured();
    create(&store);
    let renamed = store
        .rename(AgentSessionRenameInput {
            session_id: "session-1".into(),
            expected_revision: 2,
            client_operation_id: "rename-1".into(),
            title: "  手动标题  ".into(),
        })
        .unwrap();
    assert_eq!(renamed.header.title.as_deref(), Some("手动标题"));
    assert_eq!(renamed.header.goal, "Inspect nginx");
    store
        .append(
            "session-1",
            None,
            None,
            AgentSessionEventPayload::TaskLinked {
                task_id: "task-1".into(),
                goal: Some("Automatic title candidate".into()),
            },
        )
        .unwrap();
    assert_eq!(
        store.snapshot("session-1").unwrap().header.title.as_deref(),
        Some("手动标题")
    );

    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        restarted
            .snapshot("session-1")
            .unwrap()
            .header
            .title
            .as_deref(),
        Some("手动标题")
    );
}

#[test]
fn oversized_event_is_rejected_before_persistence() {
    let (_root, store) = configured();
    create(&store);
    let oversized = "x".repeat(MAX_SESSION_EVENT_BYTES);
    assert!(store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::ToolResult {
                call_id: "call-1".into(),
                name: "inspect".into(),
                status: crate::agent_runtime::AgentToolResultStatus::Completed,
                summary: "bounded summary".into(),
                data: Some(serde_json::json!({ "output": oversized })),
                duration_ms: None,
                evidence_refs: Vec::new(),
            },
        )
        .is_err());
    assert_eq!(store.snapshot("session-1").unwrap().event_count, 2);
}

#[test]
fn maximum_escaped_write_arguments_survive_session_reload() {
    let (root, store) = configured();
    create(&store);
    let content = "\\".repeat(crate::agent_runtime::MAX_WRITE_FILE_CONTENT_BYTES);
    let payload = AgentSessionEventPayload::ToolCall {
        call: RecordedToolCall {
            call_id: "large-write".into(),
            provider_call_id: None,
            name: "write_file".into(),
            native_name: Some("write_file".into()),
            arguments: serde_json::json!({"path":"page.html", "content": content, "precondition":{"mustNotExist":true}}),
            title: None,
            effect: None,
            target: None,
        },
    };
    assert!(event_payload_fits_storage_boundary(
        "session-1",
        Some("turn-1"),
        Some("step-1"),
        &payload
    )
    .unwrap());
    assert!(!event_payload_fits_inline_replay_boundary(
        "session-1",
        Some("turn-1"),
        Some("step-1"),
        &payload
    )
    .unwrap());
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            payload,
        )
        .unwrap();
    let reopened = AgentSessionStore::default();
    reopened.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        reopened.snapshot("session-1").unwrap(),
        store.snapshot("session-1").unwrap()
    );
}

#[test]
fn cancel_discards_both_lanes_before_the_terminal_event() {
    let (_root, store) = configured();
    create(&store);
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("turn-1", "turn"),
        )
        .unwrap();
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextStep,
            message("step-1", "step"),
        )
        .unwrap();
    let snapshot = store.cancel("session-1").unwrap();
    assert!(snapshot.ended);
    assert_eq!(snapshot.status, AgentSessionStatus::Cancelled);
    assert!(snapshot.inbox.next_turn.is_empty());
    assert!(snapshot.inbox.next_step.is_empty());
    let page = store
        .events_page(AgentSessionEventsRequest {
            session_id: "session-1".into(),
            cursor: None,
            limit: 32,
        })
        .unwrap();
    let operations = page
        .events
        .iter()
        .filter_map(|event| match event.payload {
            AgentSessionEventPayload::InboxSpliced { operation, .. } => Some(operation),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(
        operations,
        vec![
            AgentInboxOperation::Enqueued,
            AgentInboxOperation::Enqueued,
            AgentInboxOperation::Discarded,
            AgentInboxOperation::Discarded,
        ]
    );
    assert!(store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("late", "late")
        )
        .is_err());
}

#[test]
fn ending_requires_an_empty_inbox_and_one_complete_terminal_transition() {
    let (_root, store) = configured();
    create(&store);
    store
        .enqueue(
            "session-1",
            AgentInboxLane::NextTurn,
            message("turn-1", "pending"),
        )
        .unwrap();
    assert!(store
        .append(
            "session-1",
            None,
            None,
            AgentSessionEventPayload::SessionEnded {
                status: AgentSessionStatus::Completed,
                reason: None,
            },
        )
        .is_err());
    store.claim_turn("session-1").unwrap();
    store
        .append(
            "session-1",
            None,
            None,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Completed,
                reason: None,
            },
        )
        .unwrap();
    assert!(!store.snapshot("session-1").unwrap().ended);
    let snapshot = store
        .end("session-1", AgentSessionStatus::Completed, None)
        .unwrap();
    assert!(snapshot.ended);
    assert_eq!(snapshot.status, AgentSessionStatus::Completed);
}

#[test]
fn startup_discards_and_audits_only_an_uncommitted_bad_tail() {
    let (root, store) = configured();
    create(&store);
    let path = log_path(&root);
    OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(br#"{"version":1,"sessionId":"session-1""#)
        .unwrap();
    drop(store);

    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(restarted.snapshot("session-1").unwrap().event_count, 2);
    let list = restarted
        .list_page(AgentSessionListRequest {
            cursor: None,
            limit: 10,
        })
        .unwrap();
    assert_eq!(list.recovery_notices.len(), 1);
    assert_eq!(
        list.recovery_notices[0].action,
        AgentSessionRecoveryAction::BadTailDiscarded
    );
    assert!(root
        .path()
        .join("agent/sessions")
        .read_dir()
        .unwrap()
        .any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains("bad-tail")));
}

#[test]
fn startup_quarantines_complete_corruption_without_hiding_the_notice() {
    let (root, store) = configured();
    create(&store);
    OpenOptions::new()
        .append(true)
        .open(log_path(&root))
        .unwrap()
        .write_all(b"not-json\n")
        .unwrap();
    drop(store);

    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    assert!(restarted.snapshot("session-1").is_err());
    let list = restarted
        .list_page(AgentSessionListRequest {
            cursor: None,
            limit: 10,
        })
        .unwrap();
    assert_eq!(list.sessions.len(), 0);
    assert_eq!(
        list.recovery_notices[0].action,
        AgentSessionRecoveryAction::CorruptLogQuarantined
    );
}

#[test]
fn strict_replay_rejects_sequence_version_identity_and_timestamp_drift() {
    let base = vec![
        AgentSessionEvent::new(
            "session-1".into(),
            0,
            1_000,
            None,
            None,
            AgentSessionEventPayload::SessionCreated {
                task_id: "task-1".into(),
                goal: "goal".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: None,
                permission_mode: None,
                execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
                success_criteria: Vec::new(),
                capability_scope: None,
                subagent: None,
            },
        ),
        AgentSessionEvent::new(
            "session-1".into(),
            1,
            1_001,
            None,
            None,
            AgentSessionEventPayload::AgentCreated {
                agent_id: "session-1".into(),
                parent_agent_id: None,
            },
        ),
    ];
    for mutation in ["seq", "version", "identity", "timestamp"] {
        let mut events = base.clone();
        match mutation {
            "seq" => events[1].seq = 2,
            "version" => events[1].version = 99,
            "identity" => events[1].session_id = "session-2".into(),
            "timestamp" => events[1].time_unix_ms = 999,
            _ => unreachable!(),
        }
        assert!(
            AgentSessionRecord::from_events(events).is_err(),
            "{mutation}"
        );
    }
}

#[test]
fn pagination_cursors_and_limits_are_bounded() {
    let (_root, store) = configured();
    create(&store);
    for index in 0..3 {
        store
            .enqueue(
                "session-1",
                AgentInboxLane::NextTurn,
                message(&format!("message-{index}"), "queued"),
            )
            .unwrap();
    }
    let first = store
        .events_page(AgentSessionEventsRequest {
            session_id: "session-1".into(),
            cursor: None,
            limit: 2,
        })
        .unwrap();
    assert_eq!(first.events.len(), 2);
    assert_eq!(first.next_cursor, Some(2));
    let second = store
        .events_page(AgentSessionEventsRequest {
            session_id: "session-1".into(),
            cursor: first.next_cursor,
            limit: 10,
        })
        .unwrap();
    assert_eq!(second.events[0].seq, 2);
    assert!(store
        .events_page(AgentSessionEventsRequest {
            session_id: "session-1".into(),
            cursor: Some(99),
            limit: 1,
        })
        .is_err());
    assert!(store
        .events_page(AgentSessionEventsRequest {
            session_id: "session-1".into(),
            cursor: None,
            limit: 0,
        })
        .is_err());
}

#[test]
fn compaction_advances_one_generation_and_keeps_raw_events() {
    let (_root, store) = configured();
    create(&store);
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            None,
            AgentSessionEventPayload::TurnStart,
        )
        .unwrap();
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::StepStart,
        )
        .unwrap();
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::UserMessage {
                message: message("surface-user", "old model-visible content"),
            },
        )
        .unwrap();
    store
        .append(
            "session-1",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::StepEnd {
                reason: "completed".into(),
            },
        )
        .unwrap();
    let turn_end = store
        .append(
            "session-1",
            Some("turn-1".into()),
            None,
            AgentSessionEventPayload::TurnEnd {
                reason: "completed".into(),
            },
        )
        .unwrap();
    store
        .append(
            "session-1",
            Some("turn-2".into()),
            Some("step-2".into()),
            AgentSessionEventPayload::CompactionSummary {
                summary: "bounded summary".into(),
                replaced_through_seq: turn_end.seq,
                surface_generation: 1,
            },
        )
        .unwrap();
    store
        .append(
            "session-1",
            Some("turn-2".into()),
            Some("step-2".into()),
            AgentSessionEventPayload::CompactionEnd {
                surface_generation: 1,
                replaced_through_seq: turn_end.seq,
                status: crate::agent_runtime::AgentCompactionStatus::Completed,
                compaction_id: "cmp-completed-1".into(),
                duration_ms: None,
                reason: None,
                post_compaction_context: None,
            },
        )
        .unwrap();

    let snapshot = store.snapshot("session-1").unwrap();
    assert_eq!(snapshot.surface.generation, 1);
    assert_eq!(snapshot.surface.replaced_through_seq, Some(turn_end.seq));
    assert!(matches!(
        &snapshot.surface.messages[0],
        crate::agent_runtime::AgentSurfaceMessage::User { content, .. }
            if content == "bounded summary"
    ));
    let raw = store
        .events_page(AgentSessionEventsRequest {
            session_id: "session-1".into(),
            cursor: None,
            limit: 32,
        })
        .unwrap();
    assert!(raw.events.iter().any(|event| matches!(
        &event.payload,
        AgentSessionEventPayload::UserMessage { message }
            if message.content == "old model-visible content"
    )));
    let count_before = snapshot.event_count;
    assert!(store
        .append(
            "session-1",
            Some("turn-2".into()),
            Some("step-2".into()),
            AgentSessionEventPayload::CompactionSummary {
                summary: "invalid generation".into(),
                replaced_through_seq: turn_end.seq,
                surface_generation: 3,
            },
        )
        .is_err());
    assert_eq!(
        store.snapshot("session-1").unwrap().event_count,
        count_before
    );
}

#[cfg(unix)]
#[test]
fn persisted_directories_and_logs_are_private() {
    use std::os::unix::fs::PermissionsExt;

    let (root, store) = configured();
    create(&store);
    assert_eq!(
        fs::metadata(root.path().join("agent/sessions"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(log_path(&root)).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[cfg(unix)]
#[test]
fn startup_quarantines_log_symlinks_without_following_them() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let root = tempfile::tempdir().unwrap();
    let first = AgentSessionStore::default();
    first.configure(root.path().to_path_buf()).unwrap();
    drop(first);
    let external = root.path().join("external.txt");
    fs::write(&external, b"external").unwrap();
    fs::set_permissions(&external, fs::Permissions::from_mode(0o644)).unwrap();
    symlink(
        &external,
        root.path().join("agent/sessions/session-link.jsonl"),
    )
    .unwrap();

    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        fs::metadata(&external).unwrap().permissions().mode() & 0o777,
        0o644
    );
    let page = restarted
        .list_page(AgentSessionListRequest {
            cursor: None,
            limit: 10,
        })
        .unwrap();
    assert_eq!(
        page.recovery_notices[0].action,
        AgentSessionRecoveryAction::CorruptLogQuarantined
    );
}

#[test]
fn rejects_bound_terminal_surface_on_workbench_and_direct_targets_and_guards_project_root_bind() {
    let (_root, store) = configured();
    let ask_req = CreateAgentSessionRequest {
        session_id: "ask-workbench-guard".into(),
        task_id: "task-ask".into(),
        goal: "Answer a question".into(),
        parent_session_id: None,
        continued_from_session_id: None,
        target: Some(AgentSessionTarget {
            kind: "local".into(),
            target_id: super::super::prompt::WORKBENCH_ASK_TARGET_ID.into(),
            session_id: super::super::prompt::WORKBENCH_ASK_TARGET_ID.into(),
            label: Some("Workbench".into()),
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
        permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
        execution_surface: AgentExecutionSurface::Direct,
        success_criteria: Vec::new(),
        capability_scope: Some(super::super::AgentCapabilityScope {
            tool_names: vec!["ask_user_question".into()],
            effects: vec![super::super::AgentSessionEffect::None],
            target_ids: vec![super::super::prompt::WORKBENCH_ASK_TARGET_ID.into()],
        }),
        subagent: None,
    };
    store.create(ask_req).unwrap();

    let project_root = std::env::temp_dir()
        .join("shellspan-project-guard")
        .to_string_lossy()
        .into_owned();

    // Ask-only Workbench sessions cannot switch to BoundTerminal or bind a project root.
    assert!(store
        .append(
            "ask-workbench-guard",
            None,
            None,
            AgentSessionEventPayload::SessionExecutionSurfaceChanged {
                surface: AgentExecutionSurface::BoundTerminal,
            },
        )
        .is_err());
    assert!(store
        .append(
            "ask-workbench-guard",
            None,
            None,
            AgentSessionEventPayload::SessionProjectRootBound {
                root: project_root.clone(),
            },
        )
        .is_err());

    // Agent Workspace General (workbench-ai without ask-only capability_scope) rejects BoundTerminal
    // and updates both cwd and local_root when binding a project root.
    let general_req = CreateAgentSessionRequest {
        session_id: "agent-workspace-project-guard".into(),
        task_id: "task-general".into(),
        goal: "Inspect local repo".into(),
        parent_session_id: None,
        continued_from_session_id: None,
        target: Some(AgentSessionTarget {
            kind: "local".into(),
            target_id: super::super::prompt::WORKBENCH_ASK_TARGET_ID.into(),
            session_id: super::super::prompt::WORKBENCH_ASK_TARGET_ID.into(),
            label: Some("General".into()),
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
        permission_mode: Some(AgentSessionPermissionMode::ScopedAutopilot),
        execution_surface: AgentExecutionSurface::Direct,
        success_criteria: Vec::new(),
        capability_scope: None,
        subagent: None,
    };
    store.create(general_req).unwrap();
    assert!(store
        .append(
            "agent-workspace-project-guard",
            None,
            None,
            AgentSessionEventPayload::SessionExecutionSurfaceChanged {
                surface: AgentExecutionSurface::BoundTerminal,
            },
        )
        .is_err());
    store
        .append(
            "agent-workspace-project-guard",
            None,
            None,
            AgentSessionEventPayload::SessionProjectRootBound {
                root: project_root.clone(),
            },
        )
        .unwrap();
    let bound = store.snapshot("agent-workspace-project-guard").unwrap();
    let target = bound.header.target.expect("target");
    assert_eq!(target.cwd.as_deref(), Some(project_root.as_str()));
    assert_eq!(target.local_root.as_deref(), Some(project_root.as_str()));

    // Direct profile sessions (direct-*) without a bound PTY reject BoundTerminal.
    let direct_req = CreateAgentSessionRequest {
        session_id: "agent-direct-guard".into(),
        task_id: "task-direct".into(),
        goal: "Inspect remote".into(),
        parent_session_id: None,
        continued_from_session_id: None,
        target: Some(AgentSessionTarget {
            kind: "remote".into(),
            target_id: "profile-p1".into(),
            session_id: "direct-p1".into(),
            label: Some("prod-1".into()),
            profile_id: Some("p1".into()),
            host: Some("10.0.0.1".into()),
            port: Some(22),
            username: Some("root".into()),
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
    };
    store.create(direct_req).unwrap();
    assert!(store
        .append(
            "agent-direct-guard",
            None,
            None,
            AgentSessionEventPayload::SessionExecutionSurfaceChanged {
                surface: AgentExecutionSurface::BoundTerminal,
            },
        )
        .is_err());

    // Remote Agent Workspace project sessions use valid ASCII identifiers and reject BoundTerminal.
    let remote_project_req = CreateAgentSessionRequest {
        session_id: "agent-workspace-project-remote1".into(),
        task_id: "task-remote-project".into(),
        goal: "ping".into(),
        parent_session_id: None,
        continued_from_session_id: None,
        target: Some(AgentSessionTarget {
            kind: "remote".into(),
            target_id: "project-remote-prof-175".into(),
            session_id: "direct-prof-175".into(),
            label: Some("for-you · 175.178.66.45".into()),
            profile_id: Some("prof-175".into()),
            host: Some("175.178.66.45".into()),
            port: Some(22),
            username: Some("root".into()),
            cwd: None,
            root_path: Some("/srv/for-you".into()),
            local_root: None,
            source_root: None,
            remote_sandbox_required: None,
            local_sandbox_required: None,
        }),
        permission_mode: Some(AgentSessionPermissionMode::Operator),
        execution_surface: AgentExecutionSurface::Direct,
        success_criteria: Vec::new(),
        capability_scope: None,
        subagent: None,
    };
    let remote_snapshot = store.create(remote_project_req).unwrap();
    let remote_target = remote_snapshot
        .header
        .target
        .expect("remote project target");
    assert_eq!(remote_target.root_path.as_deref(), Some("/srv/for-you"));
    assert!(store
        .append(
            "agent-workspace-project-remote1",
            None,
            None,
            AgentSessionEventPayload::SessionExecutionSurfaceChanged {
                surface: AgentExecutionSurface::BoundTerminal,
            },
        )
        .is_err());

    // Non-terminal sessions (direct-* and workbench-ai) cannot be rebound to a terminal.
    let mut rebound_remote = remote_target.clone();
    rebound_remote.session_id = "ssh-live-1".into();
    rebound_remote.target_id = "terminal-ssh-live-1".into();
    let reconnect_remote_err = store
        .reconnect_terminal(
            "agent-workspace-project-remote1",
            "direct-prof-175",
            rebound_remote,
            false,
            AgentSessionPermissionMode::Operator,
        )
        .unwrap_err();
    assert!(reconnect_remote_err.starts_with("TERMINAL_RECONNECT_UNSUPPORTED:"));

    let rebound_local = AgentSessionTarget {
        kind: "local".into(),
        target_id: "terminal-local-1".into(),
        session_id: "local-1".into(),
        label: Some("Local".into()),
        profile_id: None,
        host: None,
        port: None,
        username: None,
        cwd: Some(project_root.clone()),
        root_path: None,
        local_root: None,
        source_root: None,
        remote_sandbox_required: None,
        local_sandbox_required: None,
    };
    let reconnect_wb_err = store
        .reconnect_terminal(
            "agent-workspace-project-guard",
            super::super::prompt::WORKBENCH_ASK_TARGET_ID,
            rebound_local,
            false,
            AgentSessionPermissionMode::Operator,
        )
        .unwrap_err();
    assert!(reconnect_wb_err.starts_with("TERMINAL_RECONNECT_UNSUPPORTED:"));
}

#[test]
fn list_page_reports_last_event_timestamp_as_updated_at_unix_ms() {
    let (root, store) = configured();
    create(&store);

    let initial = store
        .list_page(AgentSessionListRequest {
            cursor: None,
            limit: 10,
        })
        .unwrap();
    assert_eq!(initial.sessions.len(), 1);
    assert_eq!(
        initial.sessions[0].updated_at_unix_ms,
        initial.sessions[0].header.created_at_unix_ms
    );

    let appended = store
        .append(
            "session-1",
            None,
            None,
            AgentSessionEventPayload::SessionRenamed {
                title: "Renamed session".into(),
                previous_revision: initial.sessions[0].event_count,
                client_operation_id: "op-rename-1".into(),
            },
        )
        .unwrap();
    let after_append = store
        .list_page(AgentSessionListRequest {
            cursor: None,
            limit: 10,
        })
        .unwrap();
    assert_eq!(
        after_append.sessions[0].updated_at_unix_ms,
        appended.time_unix_ms
    );

    // Verify deterministic distinct created_at vs last-event timestamps across replay.
    let session_dir = root.path().join("agent/sessions");
    let created_event = AgentSessionEvent::new(
        "session-2".into(),
        0,
        1_000,
        None,
        None,
        AgentSessionEventPayload::SessionCreated {
            task_id: "task-2".into(),
            goal: "Replay timestamps".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: None,
            permission_mode: None,
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        },
    );
    let renamed_event = AgentSessionEvent::new(
        "session-2".into(),
        1,
        5_000,
        None,
        None,
        AgentSessionEventPayload::SessionRenamed {
            title: "Updated title".into(),
            previous_revision: 1,
            client_operation_id: "op-rename-2".into(),
        },
    );
    let log = format!(
        "{}\n{}\n",
        serde_json::to_string(&created_event).unwrap(),
        serde_json::to_string(&renamed_event).unwrap()
    );
    std::fs::write(session_dir.join("session-2.jsonl"), log).unwrap();

    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    let replayed = restarted
        .list_page(AgentSessionListRequest {
            cursor: None,
            limit: 10,
        })
        .unwrap();
    let session_2 = replayed
        .sessions
        .iter()
        .find(|item| item.header.session_id == "session-2")
        .expect("replayed session-2");
    assert_eq!(session_2.header.created_at_unix_ms, 1_000);
    assert_eq!(session_2.updated_at_unix_ms, 5_000);
}

#[test]
fn list_page_ignores_passive_observation_events_for_updated_at_unix_ms() {
    let (root, store) = configured();
    let session_dir = root.path().join("agent/sessions");
    let target = crate::agent_runtime::AgentSessionTarget {
        target_id: "workbench-ai".into(),
        session_id: "workbench-ai".into(),
        kind: "local".into(),
        label: Some("Local".into()),
        profile_id: None,
        host: None,
        port: None,
        username: None,
        cwd: Some("/tmp/project".into()),
        local_root: None,
        source_root: None,
        root_path: None,
        remote_sandbox_required: None,
        local_sandbox_required: None,
    };
    let scope = crate::agent_runtime::skills::SkillScope {
        target: target.clone(),
        root: "/tmp/project".into(),
        root_identity: "local:project".into(),
    };
    let created_event = AgentSessionEvent::new(
        "session-passive".into(),
        0,
        1_000,
        None,
        None,
        AgentSessionEventPayload::SessionCreated {
            task_id: "task-passive".into(),
            goal: "Ignore passive events".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(target),
            permission_mode: None,
            execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        },
    );
    let renamed_event = AgentSessionEvent::new(
        "session-passive".into(),
        1,
        5_000,
        None,
        None,
        AgentSessionEventPayload::SessionRenamed {
            title: "Original activity".into(),
            previous_revision: 1,
            client_operation_id: "op-rename-passive".into(),
        },
    );
    let scope_event = AgentSessionEvent::new(
        "session-passive".into(),
        2,
        25_000,
        None,
        None,
        AgentSessionEventPayload::FileReferenceScopeBound { scope },
    );
    let skill_event = AgentSessionEvent::new(
        "session-passive".into(),
        3,
        50_000,
        None,
        None,
        AgentSessionEventPayload::SkillCatalogObserved {
            observation: crate::agent_runtime::skills::SkillObservation {
                protocol_version: crate::agent_runtime::skills::SKILL_PROTOCOL,
                status: crate::agent_runtime::skills::SkillObservationStatus::Complete,
                snapshot: None,
                diagnostics: Vec::new(),
            },
        },
    );
    let log = format!(
        "{}\n{}\n{}\n{}\n",
        serde_json::to_string(&created_event).unwrap(),
        serde_json::to_string(&renamed_event).unwrap(),
        serde_json::to_string(&scope_event).unwrap(),
        serde_json::to_string(&skill_event).unwrap()
    );
    std::fs::write(session_dir.join("session-passive.jsonl"), log).unwrap();

    // Verify replay ignores trailing passive events.
    let restarted = AgentSessionStore::default();
    restarted.configure(root.path().to_path_buf()).unwrap();
    let replayed = restarted
        .list_page(AgentSessionListRequest {
            cursor: None,
            limit: 10,
        })
        .unwrap();
    let item = replayed
        .sessions
        .iter()
        .find(|s| s.header.session_id == "session-passive")
        .expect("replayed session-passive");
    assert_eq!(item.updated_at_unix_ms, 5_000);

    // Verify live append of a passive observation event also leaves updated_at_unix_ms unchanged.
    restarted
        .append(
            "session-passive",
            None,
            None,
            AgentSessionEventPayload::SkillCatalogObserved {
                observation: crate::agent_runtime::skills::SkillObservation {
                    protocol_version: crate::agent_runtime::skills::SKILL_PROTOCOL,
                    status: crate::agent_runtime::skills::SkillObservationStatus::Unavailable,
                    snapshot: None,
                    diagnostics: Vec::new(),
                },
            },
        )
        .unwrap();
    let after_live_append = restarted
        .list_page(AgentSessionListRequest {
            cursor: None,
            limit: 10,
        })
        .unwrap();
    let item_after = after_live_append
        .sessions
        .iter()
        .find(|s| s.header.session_id == "session-passive")
        .expect("live session-passive");
    assert_eq!(item_after.updated_at_unix_ms, 5_000);
    drop(store);
}
