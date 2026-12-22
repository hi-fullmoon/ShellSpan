use super::*;
include!("subagent_failure_recovery.rs");
include!("subagent_step_budget.rs");
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll};

use futures_util::task::{waker, ArcWake};

use super::super::{
    AgentArtifactStore, AgentExecutionSurface, NativeToolRuntimeSlot, OrchestrationToolRuntimeSlot,
};

// Exercise the real session store, registry, admission gate and HTTP adapter.
// Admission tests reserve the driver slot without sending model requests;
// recovery tests also exercise a real refused HTTP connection. Neither replaces
// the model/native runtime with a test implementation.
fn setup() -> (tempfile::TempDir, SubAgentManager, Arc<AgentEntry>) {
    setup_with_budget(default_subagent_budget())
}

fn setup_with_budget(
    budget: AgentSubagentBudget,
) -> (tempfile::TempDir, SubAgentManager, Arc<AgentEntry>) {
    setup_with_services(budget, "http://127.0.0.1:11434".into(), false)
}

#[test]
fn children_inherit_their_own_parent_workspace_on_a_shared_terminal() {
    let (storage, manager, _) = setup();
    let parent_id = "lifecycle-parent";
    let parent = manager.sessions.snapshot(parent_id).unwrap();
    let target = parent.header.target.unwrap();
    let other_workspace = tempfile::tempdir_in(storage.path()).unwrap();
    let other_target = super::super::AgentSessionTarget {
        cwd: Some(other_workspace.path().to_string_lossy().into_owned()),
        ..target.clone()
    };
    let other_id = "lifecycle-other-parent";
    manager
        .sessions
        .create(CreateAgentSessionRequest {
            session_id: other_id.into(),
            task_id: "lifecycle-other-task".into(),
            goal: "Inspect the second workspace".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(other_target.clone()),
            permission_mode: parent.header.permission_mode,
            execution_surface: parent.header.execution_surface,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    let model = manager
        .agents
        .get(parent_id)
        .unwrap()
        .unwrap()
        .model()
        .unwrap();
    manager
        .agents
        .attach(
            manager.sessions.clone(),
            other_id.into(),
            model.provider,
            model.adapter,
        )
        .unwrap();

    for (owner, expected) in [(parent_id, target), (other_id, other_target)] {
        let child_id = manager
            .create_child(
                owner,
                "Read the inherited workspace".into(),
                AgentSubagentRole::Explorer,
                "blank",
                vec![expected.target_id.clone()],
                default_subagent_budget(),
                false,
            )
            .unwrap();
        let child = manager.sessions.snapshot(&child_id).unwrap();
        assert_eq!(child.header.target.as_ref(), Some(&expected));
        assert_eq!(child.header.subagent.unwrap().target_scope, vec![expected]);
    }
}

fn setup_with_services(
    budget: AgentSubagentBudget,
    base_url: String,
    native_cancellation: bool,
) -> (tempfile::TempDir, SubAgentManager, Arc<AgentEntry>) {
    let root = tempfile::tempdir().unwrap();
    let sessions = AgentSessionStore::default();
    sessions.configure(root.path().to_path_buf()).unwrap();
    let agents = AgentRegistry::default();
    let models = ModelRegistry::default();
    let provider = AiProviderConfig {
        id: "lifecycle-route".into(),
        kind: crate::ai::AiProviderKind::Ollama,
        profile: "ollama".into(),
        base_url,
        model: "lifecycle-model".into(),
        model_definition: Some(crate::llm::catalog::fixture_definition(
            crate::ai::AiProviderKind::Ollama,
            32768,
        )),
        retry_policy: None,
        reasoning_effort: None,
        requires_api_key: false,
        api_key: None,
    };
    let adapter = models.resolve(provider.clone(), None).unwrap();
    let target = super::super::AgentSessionTarget {
        kind: "local".into(),
        target_id: "lifecycle-target".into(),
        session_id: "lifecycle-terminal".into(),
        label: None,
        profile_id: None,
        host: None,
        port: None,
        username: None,
        cwd: Some(root.path().to_string_lossy().into_owned()),
        root_path: None,
        local_root: None,
        source_root: None,
        remote_sandbox_required: None,
        local_sandbox_required: None,
    };
    let parent_request = CreateAgentSessionRequest {
        session_id: "lifecycle-parent".into(),
        task_id: "lifecycle-parent-task".into(),
        goal: "Inspect child lifecycle".into(),
        parent_session_id: None,
        continued_from_session_id: None,
        target: Some(target.clone()),
        permission_mode: Some(super::super::AgentSessionPermissionMode::RequestApproval),
        execution_surface: AgentExecutionSurface::Direct,
        success_criteria: Vec::new(),
        capability_scope: None,
        subagent: None,
    };
    sessions.create(parent_request.clone()).unwrap();
    let parent = agents
        .attach(
            sessions.clone(),
            parent_request.session_id.clone(),
            provider.clone(),
            adapter.clone(),
        )
        .unwrap();
    let scope = AgentCapabilityScope {
        tool_names: vec!["list_directory".into(), "update_plan".into()],
        effects: vec![AgentSessionEffect::ReadOnly, AgentSessionEffect::None],
        target_ids: vec![target.target_id.clone()],
    };
    sessions
        .create(CreateAgentSessionRequest {
            session_id: "lifecycle-child".into(),
            task_id: "lifecycle-child-task".into(),
            parent_session_id: Some(parent_request.session_id),
            capability_scope: Some(scope.clone()),
            subagent: Some(AgentSubagentSession {
                descriptor_id: "lifecycle-descriptor".into(),
                parent_task_id: parent_request.task_id.clone(),
                role: AgentSubagentRole::Explorer,
                continuable: true,
                depth: 1,
                inheritance: AgentSubagentInheritance::Blank,
                capability_scope: scope,
                target_scope: vec![target],
                budget,
                provider: Some(provider_descriptor(&provider)),
            }),
            ..parent_request
        })
        .unwrap();
    let handle = Arc::new(
        agents
            .attach(
                sessions.clone(),
                "lifecycle-child".into(),
                provider,
                adapter,
            )
            .unwrap(),
    );
    let entry = handle.entry();
    agents.set_owner(&entry, &parent.entry()).unwrap();
    let artifacts = AgentArtifactStore::default();
    artifacts.configure(root.path()).unwrap();
    let hooks = AgentHookBus::default();
    let native = Arc::new(NativeToolRuntimeSlot::default());
    if native_cancellation {
        use super::super::{NativeToolAdapter, NativeToolEngine, NativeToolServices};
        native
            .install(Arc::new(
                NativeToolAdapter::from_services(
                    NativeToolServices {
                        sessions: crate::models::SessionManager::default(),
                        database: crate::db::Database::open(&root.path().join("profiles.db"))
                            .unwrap(),
                        credentials: CredentialManager::new(),
                        known_hosts_path: root.path().join("known_hosts"),
                        data_root: root.path().to_path_buf(),
                    },
                    Arc::new(NativeToolEngine::default()),
                )
                .unwrap(),
            ))
            .unwrap();
    }
    let tools = AgentToolPipeline::new(
        agents.clone(),
        sessions.clone(),
        hooks.clone(),
        native,
        artifacts.clone(),
        OrchestrationToolRuntimeSlot::default(),
        Default::default(),
    );
    let manager = SubAgentManager::new(
        sessions.clone(),
        agents,
        models,
        hooks,
        tools,
        AgentCompactionManager::new(sessions, artifacts),
        AgentDriverConfig::default(),
    );
    manager
        .handles
        .lock()
        .unwrap()
        .insert(entry.session_id.clone(), handle);
    (root, manager, entry)
}

fn set_waiting(manager: &SubAgentManager, entry: &AgentEntry) {
    manager
        .sessions
        .append(
            &entry.session_id,
            None,
            None,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Waiting,
                reason: Some("waitingApproval".into()),
            },
        )
        .unwrap();
    entry.set_phase(AgentLifecyclePhase::Waiting).unwrap();
}

#[tokio::test]
async fn child_continuation_snapshot_tracks_committed_budget_and_deadline() {
    let (root, manager, entry) = setup_with_budget(AgentSubagentBudget {
        max_turns: 1,
        ..default_subagent_budget()
    });
    let available = manager.sessions.snapshot(&entry.session_id).unwrap();
    let available_events = manager.sessions.all_events(&entry.session_id).unwrap();
    assert!(
        !available
            .child_continuation
            .as_ref()
            .unwrap()
            .budget_exhausted
    );
    manager
        .sessions
        .enqueue(
            &entry.session_id,
            AgentInboxLane::NextTurn,
            AgentInboxMessage {
                message_id: "budget-initial-task".into(),
                client_submission_id: Some("budget-initial-task".into()),
                content: "Inspect continuation budget without a model request".into(),
                source: AgentMessageSource::user(),
                images: Vec::new(),
                terminal_context: None,
            },
        )
        .unwrap();
    manager
        .sessions
        .append(
            &entry.session_id,
            None,
            None,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Running,
                reason: None,
            },
        )
        .unwrap();
    assert!(manager
        .sessions
        .begin_turn_step(
            &entry.session_id,
            "continuation-turn".into(),
            "continuation-step".into()
        )
        .unwrap()
        .is_some());
    let running = manager.sessions.snapshot(&entry.session_id).unwrap();
    manager
        .sessions
        .append(
            &entry.session_id,
            Some("continuation-turn".into()),
            Some("continuation-step".into()),
            AgentSessionEventPayload::StepEnd {
                reason: "stepBudgetReached".into(),
            },
        )
        .unwrap();
    assert!(manager
        .sessions
        .end_turn_if_no_step_input(&entry.session_id, "continuation-turn", "stepBudgetReached")
        .unwrap());
    manager
        .sessions
        .append(
            &entry.session_id,
            None,
            None,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Idle,
                reason: Some("stepBudgetReached".into()),
            },
        )
        .unwrap();
    let exhausted = manager.sessions.snapshot(&entry.session_id).unwrap();
    assert_eq!(exhausted.status, AgentSessionStatus::Idle);
    assert!(!exhausted.ended);
    assert!(exhausted.header.subagent.as_ref().unwrap().continuable);
    assert!(
        exhausted
            .child_continuation
            .as_ref()
            .unwrap()
            .budget_exhausted
    );
    let rejection = manager
        .send_input(
            "lifecycle-parent",
            &entry.session_id,
            "Continue from saved progress".into(),
            Some("budget-rejected-followup".into()),
        )
        .await
        .unwrap_err();
    assert!(rejection.starts_with("subagentBudgetExhausted:"));
    let restored = AgentSessionStore::default();
    restored.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        restored
            .snapshot(&entry.session_id)
            .unwrap()
            .child_continuation,
        exhausted.child_continuation
    );

    // A real idle Session has no event at its deadline. Both admission and the UI
    // must use this original absolute deadline without resetting its allowance.
    let (_timed_root, timed_manager, timed_entry) = setup_with_budget(AgentSubagentBudget {
        timeout_ms: 3_000,
        ..default_subagent_budget()
    });
    let timed = timed_manager
        .sessions
        .snapshot(&timed_entry.session_id)
        .unwrap();
    let timed_events = timed_manager
        .sessions
        .all_events(&timed_entry.session_id)
        .unwrap();
    let deadline = timed
        .child_continuation
        .as_ref()
        .unwrap()
        .expires_at_unix_ms;
    assert_eq!(deadline, timed.header.created_at_unix_ms + 3_000);
    let budget = &timed.header.subagent.as_ref().unwrap().budget;
    assert!(child_has_remaining_budget(
        budget,
        &timed_events,
        64,
        deadline - 1
    ));
    assert!(!child_has_remaining_budget(
        budget,
        &timed_events,
        64,
        deadline
    ));
    if let Ok(path) = std::env::var("SHELLSPAN_CHILD_CONTINUATION_EVIDENCE") {
        let output = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .unwrap();
        serde_json::to_writer(
            output,
            &json!({
                "available": { "snapshot": available, "events": available_events },
                "running": { "snapshot": running },
                "exhausted": { "snapshot": exhausted, "events": manager.sessions.all_events(&entry.session_id).unwrap() },
                "timed": { "snapshot": timed, "events": timed_events },
                "rejection": rejection,
            }),
        )
        .unwrap();
    }
}

#[tokio::test]
async fn incompatible_spawn_batch_creates_no_children_and_preserves_parent() {
    let (_root, manager, _entry) = setup();
    let before = manager.sessions.snapshot("lifecycle-parent").unwrap();
    let children = manager
        .sessions
        .child_session_ids("lifecycle-parent")
        .unwrap();
    for name in ["spawn_one_shot_agent", "spawn_continuable_agent"] {
        for batch in 0..6 {
            let request = OrchestrationToolRequest {
                parent_session_id: "lifecycle-parent".into(),
                turn_id: "review-turn".into(),
                step_id: "review-step".into(),
                call: super::super::ModelToolCall {
                    call_id: format!("review-{name}-{batch}"),
                    provider_call_id: None,
                    name: name.into(),
                    arguments: json!({
                        "goal": "Read source files and inspect git history",
                        "role": "explorer",
                        "inheritanceMode": "blank",
                        "targetIds": ["lifecycle-target"],
                        "requiredTools": ["read_file", "list_directory", "search_text", "run_terminal_command"]
                    }),
                },
            };
            let error = manager
                .execute(request, CancellationToken::new())
                .await
                .unwrap_err();
            assert!(error.contains("subagent capability unavailable: run_terminal_command"));
            assert!(error.contains("No child was created"));
            assert!(error.contains("For file-only review, keep the role"));
            assert!(
                error.contains("Do not repeat this incompatible role/requiredTools combination")
            );
        }
    }
    assert_eq!(
        manager
            .sessions
            .child_session_ids("lifecycle-parent")
            .unwrap(),
        children
    );
    let after = manager.sessions.snapshot("lifecycle-parent").unwrap();
    assert_eq!(after, before);
}

#[tokio::test]
async fn continuation_winning_idle_release_keeps_its_handle_and_cancellation() {
    let (_root, manager, entry) = setup();
    assert!(entry.try_acquire_driver().unwrap());
    manager
        .send_input(
            "lifecycle-parent",
            &entry.session_id,
            "Continue from saved progress".into(),
            Some("continue-operation".into()),
        )
        .await
        .unwrap();
    manager
        .release_continuable(&entry.session_id)
        .await
        .unwrap();
    assert!(manager
        .handles
        .lock()
        .unwrap()
        .contains_key(&entry.session_id));
    assert!(Arc::ptr_eq(
        &manager.agents.get(&entry.session_id).unwrap().unwrap(),
        &entry,
    ));
    assert_eq!(
        manager
            .sessions
            .snapshot(&entry.session_id)
            .unwrap()
            .inbox
            .next_turn
            .len(),
        1
    );

    // An unconfigured native adapter is a real cancellation failure. Even then
    // the running entry must receive cancellation and remain reachable for retry.
    let error = manager.cancel_tree(&entry.session_id).await.unwrap_err();
    assert!(error.contains("native tool adapter is not configured"));
    assert!(entry.cancellation().is_cancelled());
    assert!(manager
        .handles
        .lock()
        .unwrap()
        .contains_key(&entry.session_id));
    assert!(manager
        .send_input(
            "lifecycle-parent",
            &entry.session_id,
            "Too late".into(),
            None
        )
        .await
        .unwrap_err()
        .contains("stopping"));
    entry.release_driver();
    let handle = manager
        .handles
        .lock()
        .unwrap()
        .get(&entry.session_id)
        .cloned()
        .unwrap();
    assert!(handle.dispose().await.unwrap().ended);
}

#[tokio::test]
async fn queued_input_prevents_idle_release_even_without_an_active_driver() {
    let (_root, manager, entry) = setup();
    entry
        .with_input_admission(|| {
            manager.sessions.enqueue(
                &entry.session_id,
                AgentInboxLane::NextTurn,
                AgentInboxMessage {
                    images: Vec::new(),
                    message_id: "queued-continuation".into(),
                    client_submission_id: None,
                    content: "Inspect remaining work".into(),
                    source: AgentMessageSource::user(),
                    terminal_context: None,
                },
            )
        })
        .unwrap()
        .unwrap();
    manager
        .release_continuable(&entry.session_id)
        .await
        .unwrap();
    assert!(manager
        .handles
        .lock()
        .unwrap()
        .contains_key(&entry.session_id));
    assert!(entry.is_admitting());
    assert!(entry.try_acquire_driver().unwrap());
    entry.release_driver();
}

#[tokio::test]
async fn successful_idle_release_allows_one_cold_attachment() {
    let (_root, manager, old_entry) = setup();
    manager
        .release_continuable(&old_entry.session_id)
        .await
        .unwrap();
    assert!(!manager
        .handles
        .lock()
        .unwrap()
        .contains_key(&old_entry.session_id));
    assert!(manager.agents.get(&old_entry.session_id).unwrap().is_none());
    assert!(!old_entry.try_acquire_driver().unwrap());
    assert!(
        !manager
            .sessions
            .snapshot(&old_entry.session_id)
            .unwrap()
            .ended
    );

    let entries = std::thread::scope(|scope| {
        let attach = || {
            let mut handles = manager.handles.lock().unwrap();
            manager
                .ensure_resident(&old_entry.session_id, &mut handles)
                .unwrap()
        };
        let first = scope.spawn(attach);
        let second = scope.spawn(attach);
        (first.join().unwrap(), second.join().unwrap())
    });
    assert!(Arc::ptr_eq(&entries.0, &entries.1));
    assert!(!Arc::ptr_eq(&entries.0, &old_entry));
    assert!(manager
        .handles
        .lock()
        .unwrap()
        .contains_key(&old_entry.session_id));
    // Continue through the public admission path while an actual worker lease
    // is reserved, so this lifecycle test never starts an HTTP request.
    assert!(entries.0.try_acquire_driver().unwrap());
    manager
        .send_input(
            "lifecycle-parent",
            &old_entry.session_id,
            "Resume".into(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        manager
            .sessions
            .snapshot(&old_entry.session_id)
            .unwrap()
            .inbox
            .next_turn
            .len(),
        1
    );
    entries.0.release_driver();
}

#[tokio::test]
async fn cold_cancellation_fences_attachment_until_the_terminal_event_is_durable() {
    let (_root, manager, entry) = setup();
    manager
        .release_continuable(&entry.session_id)
        .await
        .unwrap();
    let observed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let observed_by_publisher = observed.clone();
    let handles = Arc::downgrade(&manager.handles);
    manager
        .sessions
        .set_publisher(Arc::new(move |event| {
            if event.session_id == "lifecycle-child"
                && matches!(
                    event.payload,
                    AgentSessionEventPayload::SessionEnded {
                        status: AgentSessionStatus::Cancelled,
                        ..
                    }
                )
            {
                assert!(
                    handles.upgrade().unwrap().try_lock().is_err(),
                    "cold attachment must remain fenced while cancellation is committed"
                );
                observed_by_publisher.store(true, Ordering::Release);
            }
        }))
        .unwrap();
    manager.cancel_tree(&entry.session_id).await.unwrap();
    assert!(observed.load(Ordering::Acquire));
    assert!(manager.sessions.snapshot(&entry.session_id).unwrap().ended);
    assert!(manager
        .send_input(
            "lifecycle-parent",
            &entry.session_id,
            "Too late".into(),
            None,
        )
        .await
        .unwrap_err()
        .contains("terminal child"));
    assert!(manager.agents.get(&entry.session_id).unwrap().is_none());
}

#[derive(Default)]
struct WakeCounter(AtomicUsize);

impl ArcWake for WakeCounter {
    fn wake_by_ref(arc_self: &Arc<Self>) {
        arc_self.0.fetch_add(1, Ordering::Relaxed);
    }
}

#[tokio::test]
async fn waiting_child_sleeps_without_rescheduling_and_wakes_on_completion() {
    let (_root, manager, entry) = setup();
    set_waiting(&manager, &entry);
    let counter = Arc::new(WakeCounter::default());
    let task_waker = waker(counter.clone());
    let mut context = Context::from_waker(&task_waker);
    let mut wait = Box::pin(manager.await_settlement(&entry.session_id, CancellationToken::new()));
    assert!(wait.as_mut().poll(&mut context).is_pending());
    assert_eq!(
        counter.0.load(Ordering::Relaxed),
        0,
        "waiting for approval must not schedule a busy loop"
    );

    manager
        .sessions
        .terminate(
            &entry.session_id,
            AgentSessionStatus::Completed,
            "completed".into(),
        )
        .unwrap();
    entry.set_phase(AgentLifecyclePhase::Stopping).unwrap();
    assert!(counter.0.load(Ordering::Relaxed) > 0);
    let Poll::Ready(result) = wait.as_mut().poll(&mut context) else {
        panic!("a completed child must wake its settlement waiter");
    };
    assert_eq!(
        result.unwrap().snapshot.status,
        AgentSessionStatus::Completed
    );
}

#[tokio::test]
async fn settlement_waits_for_driver_release_and_does_not_miss_notifications() {
    let (_root, manager, entry) = setup();
    assert!(entry.try_acquire_driver().unwrap());
    let counter = Arc::new(WakeCounter::default());
    let task_waker = waker(counter.clone());
    let mut context = Context::from_waker(&task_waker);
    let mut wait = Box::pin(manager.await_settlement(&entry.session_id, CancellationToken::new()));
    assert!(wait.as_mut().poll(&mut context).is_pending());
    manager
        .sessions
        .terminate(
            &entry.session_id,
            AgentSessionStatus::Completed,
            "completed".into(),
        )
        .unwrap();
    entry.set_phase(AgentLifecyclePhase::Stopping).unwrap();
    assert!(
        wait.as_mut().poll(&mut context).is_pending(),
        "durable completion must still join the active driver"
    );
    entry.release_driver();
    assert!(counter.0.load(Ordering::Relaxed) > 0);
    assert!(wait.as_mut().poll(&mut context).is_ready());
}

#[tokio::test(start_paused = true)]
async fn waiting_child_timeout_still_cancels_and_preserves_failed_cleanup_handle() {
    let (_root, manager, entry) = setup();
    set_waiting(&manager, &entry);
    let error = manager
        .await_settlement(&entry.session_id, CancellationToken::new())
        .await
        .err()
        .unwrap();
    assert!(error.contains("native tool adapter is not configured"));
    assert!(entry.cancellation().is_cancelled());
    assert!(manager
        .handles
        .lock()
        .unwrap()
        .contains_key(&entry.session_id));
}

#[tokio::test]
async fn waiting_child_parent_cancellation_wakes_without_a_state_change() {
    let (_root, manager, entry) = setup();
    set_waiting(&manager, &entry);
    let cancellation = CancellationToken::new();
    let mut wait = Box::pin(manager.await_settlement(&entry.session_id, cancellation.clone()));
    assert!(futures_util::poll!(&mut wait).is_pending());
    cancellation.cancel();
    let error = wait.await.err().unwrap();
    assert!(error.contains("native tool adapter is not configured"));
    assert!(entry.cancellation().is_cancelled());
}

#[tokio::test]
async fn tool_admission_and_continuation_only_enforce_explicit_call_limits() {
    for limit in [None, Some(21)] {
        let (_root, manager, entry) = setup_with_budget(AgentSubagentBudget {
            max_tool_calls: limit,
            ..default_subagent_budget()
        });
        // Reserve the real driver slot so input admission cannot issue a model request.
        assert!(entry.try_acquire_driver().unwrap());
        manager
            .send_input(
                "lifecycle-parent",
                &entry.session_id,
                "Record task progress".into(),
                None,
            )
            .await
            .unwrap();
        manager
            .sessions
            .begin_turn_step(
                &entry.session_id,
                "budget-turn".into(),
                "budget-step".into(),
            )
            .unwrap();
        let calls = (0..40).map(|index| super::super::ModelToolCall {
            call_id: format!("plan-{index}"),
            provider_call_id: None,
            name: "update_plan".into(),
            arguments: json!({"steps": [{"id": "progress", "title": format!("Progress {index}"), "status": "inProgress"}]}),
        }).collect();
        let result = manager
            .tools
            .process_model_calls(
                &entry,
                "budget-turn",
                "budget-step",
                "budget-request",
                calls,
            )
            .await;
        if limit.is_some() {
            assert!(result
                .unwrap_err()
                .starts_with("subagentToolBudgetExceeded:"));
        } else {
            assert_eq!(
                result.unwrap(),
                super::super::ToolPipelineSettlement::Completed
            );
        }
        let events = manager.sessions.all_events(&entry.session_id).unwrap();
        let accepted = limit.unwrap_or(40);
        assert_eq!(
            super::super::tool_pipeline::admitted_tool_calls(&events),
            accepted
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    event.payload,
                    AgentSessionEventPayload::ToolResult {
                        status: AgentToolResultStatus::Completed,
                        ..
                    }
                ))
                .count(),
            accepted as usize
        );
        let snapshot = manager.sessions.snapshot(&entry.session_id).unwrap();
        assert_eq!(snapshot.task.plan.unwrap().version, u64::from(accepted));
        let continuation = manager
            .send_input(
                "lifecycle-parent",
                &entry.session_id,
                "Continue from saved progress".into(),
                None,
            )
            .await;
        if limit.is_some() {
            assert!(continuation
                .unwrap_err()
                .starts_with("subagentBudgetExhausted:"));
        } else {
            continuation.unwrap();
        }
        entry.release_driver();
    }
}

#[test]
fn fleet_tool_budget_is_optional_validated_and_restored_from_the_log() {
    for limit in [None, Some(1), Some(4096)] {
        let (root, manager, _entry) = setup();
        // An omitted plan budget and a supplied budget with no call limit are both unlimited.
        for budget in [
            None,
            Some(AgentSubagentBudget {
                max_tool_calls: limit,
                ..fleet_role_budget()
            }),
        ] {
            let plan = manager
                .plan_fleet(AgentFleetPlanRequest {
                    parent_session_id: "lifecycle-parent".into(),
                    targets: vec![AgentFleetTargetRequest {
                        target_id: "lifecycle-target".into(),
                        goal: "Inspect the local directory".into(),
                    }],
                    canary_size: 1,
                    wave_size: 1,
                    failure_threshold: 0,
                    budget: budget.clone(),
                })
                .unwrap();
            let id = plan.fleet.fleet_id.as_deref().unwrap();
            assert_eq!(plan.fleet.budget, budget);
            // Reopen the real store and discard the coordinator's in-memory state.
            let reloaded = AgentSessionStore::default();
            reloaded.configure(root.path().to_path_buf()).unwrap();
            let mut restored = manager.clone();
            restored.sessions = reloaded;
            restored.fleets.lock().unwrap().clear();
            restored
                .ensure_fleet_loaded("lifecycle-parent", id)
                .unwrap();
            let fleets = restored.fleets.lock().unwrap();
            let fleet = fleets.get(id).unwrap();
            assert_eq!(fleet.budget, budget);
            assert_eq!(
                fleet
                    .budget
                    .clone()
                    .unwrap_or_else(fleet_role_budget)
                    .max_tool_calls,
                budget.as_ref().and_then(|budget| budget.max_tool_calls)
            );
        }
    }
    for limit in [0, 4097] {
        let (_root, manager, _entry) = setup();
        assert!(manager
            .plan_fleet(AgentFleetPlanRequest {
                parent_session_id: "lifecycle-parent".into(),
                targets: vec![AgentFleetTargetRequest {
                    target_id: "lifecycle-target".into(),
                    goal: "Inspect the local directory".into(),
                }],
                canary_size: 1,
                wave_size: 1,
                failure_threshold: 0,
                budget: Some(AgentSubagentBudget {
                    max_tool_calls: Some(limit),
                    ..fleet_role_budget()
                }),
            })
            .unwrap_err()
            .contains("subagent execution budget is outside native bounds"));
        assert!(manager.fleets.lock().unwrap().is_empty());
    }
}

#[test]
fn ancestor_can_inspect_descendant_but_cannot_mutate_it() {
    let (_root, manager, _entry) = setup();
    let parent_id = "lifecycle-parent";
    let parent = manager.sessions.snapshot(parent_id).unwrap();
    let target = parent.header.target.unwrap();

    let child_id = manager
        .create_child(
            parent_id,
            "Coordinate inspection".into(),
            AgentSubagentRole::General,
            "blank",
            vec![target.target_id.clone()],
            default_subagent_budget(),
            true,
        )
        .unwrap();
    let grandchild_id = manager
        .create_child(
            &child_id,
            "Collect disk info".into(),
            AgentSubagentRole::Operator,
            "blank",
            vec![target.target_id.clone()],
            default_subagent_budget(),
            false,
        )
        .unwrap();

    let inspection = manager.inspect_child(parent_id, &grandchild_id).unwrap();
    assert_eq!(inspection.snapshot.header.session_id, grandchild_id);
    assert_eq!(
        inspection.snapshot.header.parent_session_id.as_deref(),
        Some(child_id.as_str())
    );

    assert_eq!(
        manager
            .ensure_owned_child(parent_id, &grandchild_id)
            .unwrap_err(),
        "parent Session does not own the requested child"
    );

    let unrelated_id = "lifecycle-unrelated-parent";
    manager
        .sessions
        .create(CreateAgentSessionRequest {
            session_id: unrelated_id.into(),
            task_id: "lifecycle-unrelated-task".into(),
            goal: "Unrelated session".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(target),
            permission_mode: parent.header.permission_mode,
            execution_surface: parent.header.execution_surface,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    assert_eq!(
        manager
            .inspect_child(unrelated_id, &grandchild_id)
            .unwrap_err(),
        "parent Session does not own the requested child"
    );
}

#[tokio::test]
async fn subagent_remote_target_explains_trash_file_is_local_only() {
    let (_storage, manager, _) = setup();
    let parent = manager.sessions.snapshot("lifecycle-parent").unwrap();
    let mut target = parent.header.target.unwrap();
    target.target_id = "remote-trash-target".into();
    target.kind = "remote".into();
    target.profile_id = Some("prod-ssh".into());
    target.host = Some("10.0.0.10".into());
    target.port = Some(22);
    target.username = Some("root".into());
    target.root_path = Some("/root".into());
    manager
        .sessions
        .create(CreateAgentSessionRequest {
            session_id: "remote-trash-parent".into(),
            task_id: "remote-trash-task".into(),
            goal: "Inspect remote files".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(target),
            permission_mode: Some(super::super::AgentSessionPermissionMode::Operator),
            execution_surface: AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    let request = OrchestrationToolRequest {
        parent_session_id: "remote-trash-parent".into(),
        turn_id: "trash-turn".into(),
        step_id: "trash-step".into(),
        call: super::super::ModelToolCall {
            call_id: "trash-child-call".into(),
            provider_call_id: None,
            name: "spawn_one_shot_agent".into(),
            arguments: json!({
                "goal": "Move /root/agent_test_demo.txt to trash",
                "role": "operator",
                "inheritanceMode": "blank",
                "targetIds": ["remote-trash-target"],
                "requiredTools": ["trash_file", "list_directory"]
            }),
        },
    };
    let error = manager
        .execute(request, CancellationToken::new())
        .await
        .unwrap_err();
    assert!(error.contains("subagent capability unavailable: trash_file"));
    assert!(error.contains("No child was created"));
    assert!(error.contains("only available for frozen local workspaces"));
    assert!(manager
        .sessions
        .child_session_ids("remote-trash-parent")
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn failed_continuable_children_release_handle_slots_beyond_concurrent_limit() {
    let (_storage, manager, _) = setup();
    let initial_handles = manager.handles.lock().unwrap().len();
    let parent = manager.sessions.snapshot("lifecycle-parent").unwrap();
    let target_id = parent.header.target.unwrap().target_id;
    for index in 0..17 {
        let child_id = manager
            .create_child(
                "lifecycle-parent",
                format!("Continuable task {index}"),
                AgentSubagentRole::Explorer,
                "blank",
                vec![target_id.clone()],
                default_subagent_budget(),
                true,
            )
            .unwrap();
        let entry = manager.agents.get(&child_id).unwrap().unwrap();
        entry.set_phase(AgentLifecyclePhase::Stopping).unwrap();
        manager
            .sessions
            .terminate(
                &child_id,
                AgentSessionStatus::Failed,
                "modelFailure: simulated".into(),
            )
            .unwrap();
        manager
            .release_or_dispose_child(&child_id, true)
            .await
            .unwrap();
        assert!(
            !manager.handles.lock().unwrap().contains_key(&child_id),
            "failed continuable child {child_id} must release handle slot"
        );
        assert!(
            manager.agents.get(&child_id).unwrap().is_none(),
            "failed continuable child {child_id} must detach from agent registry"
        );
    }
    assert_eq!(manager.handles.lock().unwrap().len(), initial_handles);
}

mod fleet_tool_budget_tests {
    use super::*;
    include!("fleet_tool_budget.rs");
}

mod scheduling_regressions {
    use super::*;
    include!("subagent_scheduling.rs");
}
