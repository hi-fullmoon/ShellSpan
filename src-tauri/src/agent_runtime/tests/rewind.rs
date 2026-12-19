#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_runtime::{
        derive_surface, derive_task, AgentAssistantContentBlock, AgentCompactionStatus,
        AgentExecutionSurface, AgentInboxMessage, AgentMessageSource, AgentPlanStep,
        AgentPlanStepStatus, AgentSessionEvent, AgentSessionPermissionMode, AgentSessionStatus,
        AgentSessionStore, AgentToolResultStatus, RecordedToolCall,
    };

    fn scoped_event(
        session_id: &str,
        seq: u64,
        turn_id: Option<&str>,
        step_id: Option<&str>,
        payload: AgentSessionEventPayload,
    ) -> AgentSessionEvent {
        AgentSessionEvent::new(
            session_id.into(),
            seq,
            1_797_678_000_000 + seq * 100,
            turn_id.map(str::to_string),
            step_id.map(str::to_string),
            payload,
        )
    }

    fn base_session_events() -> Vec<AgentSessionEvent> {
        vec![
            scoped_event(
                "sess-rewind",
                0,
                None,
                None,
                AgentSessionEventPayload::SessionCreated {
                    task_id: "task-rewind".into(),
                    goal: "test rewind".into(),
                    parent_session_id: None,
                    continued_from_session_id: None,
                    target: None,
                    permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
                    execution_surface: AgentExecutionSurface::Direct,
                    success_criteria: Vec::new(),
                    capability_scope: None,
                    subagent: None,
                },
            ),
            scoped_event(
                "sess-rewind",
                1,
                None,
                None,
                AgentSessionEventPayload::AgentCreated {
                    agent_id: "agent-1".into(),
                    parent_agent_id: None,
                },
            ),
        ]
    }

    fn append_turn(
        events: &mut Vec<AgentSessionEvent>,
        turn_id: &str,
        step_id: &str,
        msg_id: &str,
        text: &str,
        effect: Option<AgentSessionEffect>,
    ) {
        let sid = "sess-rewind";
        let mut seq = events.len() as u64;
        let mut next = || {
            let current = seq;
            seq += 1;
            current
        };
        let s = next();
        events.push(scoped_event(
            sid,
            s,
            None,
            None,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Running,
                reason: None,
            },
        ));
        let s = next();
        events.push(scoped_event(
            sid,
            s,
            Some(turn_id),
            None,
            AgentSessionEventPayload::TurnStart,
        ));
        let s = next();
        events.push(scoped_event(
            sid,
            s,
            Some(turn_id),
            Some(step_id),
            AgentSessionEventPayload::StepStart,
        ));
        let s = next();
        events.push(scoped_event(
            sid,
            s,
            Some(turn_id),
            Some(step_id),
            AgentSessionEventPayload::UserMessage {
                message: AgentInboxMessage {
                    images: Vec::new(),
                    message_id: msg_id.into(),
                    client_submission_id: None,
                    content: text.into(),
                    source: AgentMessageSource::user(),
                    terminal_context: None,
                },
            },
        ));
        if let Some(effect) = effect {
            let call_id = format!("call-{msg_id}");
            let s = next();
            events.push(scoped_event(
                sid,
                s,
                Some(turn_id),
                Some(step_id),
                AgentSessionEventPayload::ToolCall {
                    call: RecordedToolCall {
                        call_id: call_id.clone(),
                        provider_call_id: None,
                        name: "execute_command".into(),
                        native_name: None,
                        arguments: serde_json::json!({ "command": "systemctl restart nginx" }),
                        title: Some("Restart nginx".into()),
                        effect: Some(effect),
                        target: None,
                    },
                },
            ));
            let s = next();
            events.push(scoped_event(
                sid,
                s,
                Some(turn_id),
                Some(step_id),
                AgentSessionEventPayload::ToolExecution {
                    call_id: call_id.clone(),
                    status: super::super::AgentToolExecutionStatus::Dispatched,
                    idempotency: "no".into(),
                },
            ));
            let s = next();
            events.push(scoped_event(
                sid,
                s,
                Some(turn_id),
                Some(step_id),
                AgentSessionEventPayload::ToolResult {
                    call_id,
                    name: "execute_command".into(),
                    status: AgentToolResultStatus::Completed,
                    summary: "restarted nginx".into(),
                    data: None,
                    duration_ms: Some(120),
                    evidence_refs: Vec::new(),
                },
            ));
        }
        let s = next();
        events.push(scoped_event(
            sid,
            s,
            Some(turn_id),
            Some(step_id),
            AgentSessionEventPayload::AssistantMessage {
                message_id: format!("asst-{msg_id}"),
                content: vec![AgentAssistantContentBlock::Text {
                    text: format!("Reply to {text}"),
                }],
                stop_reason: super::super::AgentStopReason::Stop,
                interrupted: false,
                usage: super::super::AgentTokenUsage::default(),
                replay: None,
            },
        ));
        let s = next();
        events.push(scoped_event(
            sid,
            s,
            Some(turn_id),
            Some(step_id),
            AgentSessionEventPayload::StepEnd {
                reason: "completed".into(),
            },
        ));
        let s = next();
        events.push(scoped_event(
            sid,
            s,
            Some(turn_id),
            None,
            AgentSessionEventPayload::TurnEnd {
                reason: "completed".into(),
            },
        ));
        let s = next();
        events.push(scoped_event(
            sid,
            s,
            None,
            None,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Idle,
                reason: None,
            },
        ));
    }

    #[test]
    fn preview_detects_side_effects_and_preserves_session_config() {
        let mut events = base_session_events();
        append_turn(&mut events, "turn-1", "step-1", "msg-1", "first", None);
        // Change permission mode after turn-1 start; rewind must preserve it.
        let perm_seq = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            perm_seq,
            None,
            None,
            AgentSessionEventPayload::SessionPermissionChanged {
                mode: AgentSessionPermissionMode::ScopedAutopilot,
            },
        ));
        append_turn(
            &mut events,
            "turn-2",
            "step-2",
            "msg-2",
            "restart service",
            Some(AgentSessionEffect::StateChange),
        );

        let preview = build_rewind_preview(&events, "msg-2").expect("preview should succeed");
        assert_eq!(preview.removed_turn_count, 1);
        assert_eq!(preview.removed_user_message_count, 1);
        assert_eq!(preview.restorable_draft.content, "restart service");
        assert_eq!(preview.unreverted_side_effects.len(), 1);
        assert_eq!(
            preview.unreverted_side_effects[0].summary,
            "systemctl restart nginx"
        );
        assert!(!preview.crosses_compaction);

        let rewind_seq = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            rewind_seq,
            None,
            None,
            AgentSessionEventPayload::SessionRewound {
                rewind_id: "rewind-1".into(),
                keep_through_seq: preview.keep_through_seq,
                target_message_seq: preview.target_message_seq,
                target_message_id: preview.target_message_id,
                target_turn_id: preview.target_turn_id,
                surface_generation: 1,
                file_rollback: None,
                unreverted_side_effect_count: 1,
            },
        ));

        let surface = derive_surface(&events).expect("surface should derive cleanly");
        assert_eq!(surface.generation, 1);
        assert_eq!(surface.replaced_through_seq, None);
        assert_eq!(surface.messages.len(), 2); // turn-1 user + assistant only
        assert!(effective_events(&events).iter().any(|event| matches!(
            event.payload,
            AgentSessionEventPayload::SessionPermissionChanged {
                mode: AgentSessionPermissionMode::ScopedAutopilot
            }
        )));
    }

    #[test]
    fn rewinding_across_compaction_restores_original_history_and_advances_generation() {
        let mut events = base_session_events();
        append_turn(&mut events, "turn-1", "step-1", "msg-1", "hello", None);
        let turn1_end = events
            .iter()
            .rev()
            .find(|event| matches!(event.payload, AgentSessionEventPayload::TurnEnd { .. }))
            .unwrap()
            .seq;
        let summary_seq = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            summary_seq,
            Some("turn-1"),
            Some("step-1"),
            AgentSessionEventPayload::CompactionSummary {
                summary: "compact summary".into(),
                replaced_through_seq: turn1_end,
                surface_generation: 1,
            },
        ));
        let end_seq = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            end_seq,
            Some("turn-1"),
            Some("step-1"),
            AgentSessionEventPayload::CompactionEnd {
                surface_generation: 1,
                replaced_through_seq: turn1_end,
                status: AgentCompactionStatus::Completed,
                compaction_id: Some("cmp-1".into()),
                duration_ms: Some(100),
                reason: None,
                post_compaction_context: None,
            },
        ));
        append_turn(&mut events, "turn-2", "step-2", "msg-2", "follow up", None);

        let preview = build_rewind_preview(&events, "msg-1").expect("preview should succeed");
        assert!(preview.crosses_compaction);
        assert_eq!(preview.removed_turn_count, 2);

        let rewind_seq = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            rewind_seq,
            None,
            None,
            AgentSessionEventPayload::SessionRewound {
                rewind_id: "rewind-cross".into(),
                keep_through_seq: preview.keep_through_seq,
                target_message_seq: preview.target_message_seq,
                target_message_id: preview.target_message_id,
                target_turn_id: preview.target_turn_id,
                surface_generation: max_surface_generation(&events) + 1,
                file_rollback: None,
                unreverted_side_effect_count: 0,
            },
        ));

        let surface = derive_surface(&events).expect("surface after cross-compaction rewind");
        assert_eq!(surface.generation, 2);
        assert_eq!(surface.replaced_through_seq, None);
        assert!(surface.messages.is_empty());

        // Appending a fresh turn and compacting at generation 3 must remain valid.
        append_turn(
            &mut events,
            "turn-3",
            "step-3",
            "msg-3",
            "fresh start",
            None,
        );
        let turn3_end = events
            .iter()
            .rev()
            .find(|event| matches!(event.payload, AgentSessionEventPayload::TurnEnd { .. }))
            .unwrap()
            .seq;
        let next_sum = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            next_sum,
            Some("turn-3"),
            Some("step-3"),
            AgentSessionEventPayload::CompactionSummary {
                summary: "fresh summary".into(),
                replaced_through_seq: turn3_end,
                surface_generation: 3,
            },
        ));
        let next_end = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            next_end,
            Some("turn-3"),
            Some("step-3"),
            AgentSessionEventPayload::CompactionEnd {
                surface_generation: 3,
                replaced_through_seq: turn3_end,
                status: AgentCompactionStatus::Completed,
                compaction_id: Some("cmp-2".into()),
                duration_ms: Some(50),
                reason: None,
                post_compaction_context: None,
            },
        ));
        let after = derive_surface(&events).expect("compaction after rewind must stay consecutive");
        assert_eq!(after.generation, 3);
    }

    #[test]
    fn task_plan_and_store_roundtrip_revert_cleanly_across_restart() {
        let root = tempfile::tempdir().unwrap();
        let store = AgentSessionStore::default();
        store.configure(root.path().to_path_buf()).unwrap();
        store
            .create(crate::agent_runtime::CreateAgentSessionRequest {
                session_id: "sess-store".into(),
                task_id: "task-store".into(),
                goal: "rewind test".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: None,
                permission_mode: Some(AgentSessionPermissionMode::RequestApproval),
                execution_surface: AgentExecutionSurface::Direct,
                success_criteria: Vec::new(),
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        store
            .append(
                "sess-store",
                None,
                None,
                AgentSessionEventPayload::AgentCreated {
                    agent_id: "agent-store".into(),
                    parent_agent_id: None,
                },
            )
            .unwrap();
        store
            .append(
                "sess-store",
                None,
                None,
                AgentSessionEventPayload::AgentStatus {
                    status: AgentSessionStatus::Running,
                    reason: None,
                },
            )
            .unwrap();
        store
            .append(
                "sess-store",
                Some("turn-1".into()),
                None,
                AgentSessionEventPayload::TurnStart,
            )
            .unwrap();
        store
            .append(
                "sess-store",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::StepStart,
            )
            .unwrap();
        store
            .append(
                "sess-store",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::UserMessage {
                    message: AgentInboxMessage {
                        images: Vec::new(),
                        message_id: "msg-store-1".into(),
                        client_submission_id: None,
                        content: "do work".into(),
                        source: AgentMessageSource::user(),
                        terminal_context: None,
                    },
                },
            )
            .unwrap();
        store
            .append(
                "sess-store",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::TaskPlan {
                    version: 1,
                    steps: vec![AgentPlanStep {
                        id: "s1".into(),
                        title: "step one".into(),
                        detail: None,
                        status: AgentPlanStepStatus::InProgress,
                        evidence_refs: Vec::new(),
                    }],
                },
            )
            .unwrap();
        store
            .append(
                "sess-store",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::StepEnd {
                    reason: "completed".into(),
                },
            )
            .unwrap();
        store
            .append(
                "sess-store",
                Some("turn-1".into()),
                None,
                AgentSessionEventPayload::TurnEnd {
                    reason: "completed".into(),
                },
            )
            .unwrap();
        store
            .append(
                "sess-store",
                None,
                None,
                AgentSessionEventPayload::AgentStatus {
                    status: AgentSessionStatus::Idle,
                    reason: None,
                },
            )
            .unwrap();

        let result = store
            .rewind(
                "sess-store",
                "msg-store-1",
                None,
                Vec::new(),
                &HashSet::new(),
            )
            .unwrap();
        assert_eq!(result.restored_draft.content, "do work");
        assert!(result.snapshot.surface.messages.is_empty());
        assert!(result.snapshot.task.plan.is_none());
        assert_eq!(result.snapshot.surface.generation, 1);

        // Reload from disk and verify exact state parity.
        let reloaded = AgentSessionStore::default();
        reloaded.configure(root.path().to_path_buf()).unwrap();
        let snap = reloaded.snapshot("sess-store").unwrap();
        assert!(snap.surface.messages.is_empty());
        assert!(snap.task.plan.is_none());
        assert_eq!(snap.surface.generation, 1);
        assert!(derive_task(&reloaded.all_events("sess-store").unwrap())
            .plan
            .is_none());
        // Already-rewound target must be rejected on a second rewind attempt.
        assert!(reloaded
            .preview_rewind("sess-store", "msg-store-1")
            .is_err());
    }

    #[test]
    fn phase2_extracts_checkpoint_refs_suppresses_covered_side_effects_and_summarizes_rollback() {
        let mut events = base_session_events();
        let sid = "sess-rewind";
        let next = |events: &mut Vec<AgentSessionEvent>,
                    turn: Option<&str>,
                    step: Option<&str>,
                    payload: AgentSessionEventPayload| {
            let seq = events.len() as u64;
            events.push(scoped_event(sid, seq, turn, step, payload));
        };
        next(
            &mut events,
            Some("turn-1"),
            None,
            AgentSessionEventPayload::TurnStart,
        );
        next(
            &mut events,
            Some("turn-1"),
            None,
            AgentSessionEventPayload::UserMessage {
                message: AgentInboxMessage {
                    images: Vec::new(),
                    message_id: "msg-cp-1".into(),
                    client_submission_id: None,
                    content: "edit file".into(),
                    source: AgentMessageSource::user(),
                    terminal_context: None,
                },
            },
        );
        next(
            &mut events,
            Some("turn-1"),
            Some("step-1"),
            AgentSessionEventPayload::ToolCall {
                call: RecordedToolCall {
                    call_id: "call-edit".into(),
                    provider_call_id: None,
                    name: "edit_file".into(),
                    native_name: None,
                    arguments: serde_json::json!({ "path": "src/a.ts" }),
                    title: Some("Edit src/a.ts".into()),
                    effect: Some(AgentSessionEffect::StateChange),
                    target: None,
                },
            },
        );
        next(
            &mut events,
            Some("turn-1"),
            Some("step-1"),
            AgentSessionEventPayload::ToolResult {
                call_id: "call-edit".into(),
                name: "edit_file".into(),
                status: AgentToolResultStatus::Completed,
                summary: "edited src/a.ts".into(),
                data: Some(serde_json::json!({ "checkpointId": "checkpoint-001" })),
                duration_ms: Some(15),
                evidence_refs: Vec::new(),
            },
        );
        next(
            &mut events,
            Some("turn-1"),
            Some("step-1"),
            AgentSessionEventPayload::ToolCall {
                call: RecordedToolCall {
                    call_id: "call-cmd".into(),
                    provider_call_id: None,
                    name: "execute_command".into(),
                    native_name: None,
                    arguments: serde_json::json!({ "command": "echo hi" }),
                    title: Some("Run echo".into()),
                    effect: Some(AgentSessionEffect::StateChange),
                    target: None,
                },
            },
        );
        next(
            &mut events,
            Some("turn-1"),
            Some("step-1"),
            AgentSessionEventPayload::ToolResult {
                call_id: "call-cmd".into(),
                name: "execute_command".into(),
                status: AgentToolResultStatus::Completed,
                summary: "ran echo".into(),
                data: None,
                duration_ms: Some(5),
                evidence_refs: Vec::new(),
            },
        );
        next(
            &mut events,
            None,
            None,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Idle,
                reason: None,
            },
        );

        let refs = extract_rewind_checkpoint_refs(&events, "msg-cp-1").unwrap();
        assert_eq!(
            refs,
            vec![("call-edit".to_string(), "checkpoint-001".to_string())]
        );

        let covered: HashSet<String> = refs.into_iter().map(|(c, _)| c).collect();
        let preview = build_rewind_preview_with_checkpoints(
            &events,
            "msg-cp-1",
            vec![AgentRewindFileChange {
                checkpoint_id: "checkpoint-001".into(),
                target_kind: "local".into(),
                target_id: "local".into(),
                target_path: "/repo/src/a.ts".into(),
                original_exists: true,
                has_conflict: false,
                edit_count: 1,
            }],
            &covered,
        )
        .unwrap();
        assert_eq!(preview.file_changes.len(), 1);
        assert_eq!(preview.unreverted_side_effects.len(), 1);
        assert_eq!(preview.unreverted_side_effects[0].call_id, "call-cmd");

        let mut paths = HashMap::new();
        paths.insert("checkpoint-001".to_string(), "/repo/src/a.ts".to_string());
        paths.insert("checkpoint-002".to_string(), "/repo/src/b.ts".to_string());
        let (summary, skipped) = build_rewind_file_rollback_summary(
            1,
            &["checkpoint-002".to_string(), "checkpoint-002".to_string()],
            &paths,
        );
        assert_eq!(skipped, vec!["/repo/src/b.ts".to_string()]);
        let summary = summary.expect("summary expected");
        assert_eq!(
            summary.mode,
            crate::agent_runtime::AgentRewindFileRollbackMode::Partial
        );
        assert_eq!(summary.restored_count, 1);
        assert_eq!(summary.skipped_conflict_count, 1);

        let (none_summary, none_skipped) = build_rewind_file_rollback_summary(0, &[], &paths);
        assert!(none_summary.is_none());
        assert!(none_skipped.is_empty());
    }

    #[test]
    fn side_effect_summary_prefers_redacted_command_over_boilerplate_status() {
        let mut events = base_session_events();
        let sid = "sess-rewind";
        let push = |events: &mut Vec<AgentSessionEvent>,
                    turn: Option<&str>,
                    step: Option<&str>,
                    payload: AgentSessionEventPayload| {
            let seq = events.len() as u64;
            events.push(scoped_event(sid, seq, turn, step, payload));
        };
        push(
            &mut events,
            Some("turn-1"),
            None,
            AgentSessionEventPayload::TurnStart,
        );
        push(
            &mut events,
            Some("turn-1"),
            None,
            AgentSessionEventPayload::UserMessage {
                message: AgentInboxMessage {
                    images: Vec::new(),
                    message_id: "msg-cmd-1".into(),
                    client_submission_id: None,
                    content: "deploy".into(),
                    source: AgentMessageSource::user(),
                    terminal_context: None,
                },
            },
        );
        push(
            &mut events,
            Some("turn-1"),
            Some("step-1"),
            AgentSessionEventPayload::ToolCall {
                call: RecordedToolCall {
                    call_id: "call-1".into(),
                    provider_call_id: None,
                    name: "run_terminal_command".into(),
                    native_name: None,
                    arguments: serde_json::json!({
                        "command": "curl -H \"Authorization: Bearer sk-1234567890abcdef\" https://example.com/deploy"
                    }),
                    title: None,
                    effect: Some(AgentSessionEffect::StateChange),
                    target: None,
                },
            },
        );
        push(
            &mut events,
            Some("turn-1"),
            Some("step-1"),
            AgentSessionEventPayload::ToolExecution {
                call_id: "call-1".into(),
                status: super::super::AgentToolExecutionStatus::Dispatched,
                idempotency: "no".into(),
            },
        );
        push(
            &mut events,
            Some("turn-1"),
            Some("step-1"),
            AgentSessionEventPayload::ToolResult {
                call_id: "call-1".into(),
                name: "run_terminal_command".into(),
                status: AgentToolResultStatus::Completed,
                summary: "Direct command reached Exited.".into(),
                data: None,
                duration_ms: Some(12),
                evidence_refs: Vec::new(),
            },
        );
        push(
            &mut events,
            None,
            None,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Idle,
                reason: None,
            },
        );

        let preview = build_rewind_preview(&events, "msg-cmd-1").unwrap();
        assert_eq!(preview.unreverted_side_effects.len(), 1);
        let summary = &preview.unreverted_side_effects[0].summary;
        assert!(summary.contains("curl -H"), "summary was: {summary}");
        assert!(
            !summary.contains("Direct command reached"),
            "summary should ignore boilerplate status: {summary}"
        );
        assert!(
            !summary.contains("sk-1234567890abcdef"),
            "summary must redact bearer token: {summary}"
        );
    }

    #[test]
    fn rewinding_after_compaction_preserves_active_compaction_summary() {
        let mut events = base_session_events();
        append_turn(&mut events, "turn-1", "step-1", "msg-1", "early work", None);
        let turn1_end_seq = events
            .iter()
            .rev()
            .find(|event| matches!(event.payload, AgentSessionEventPayload::TurnEnd { .. }))
            .unwrap()
            .seq;
        let comp_summary_seq = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            comp_summary_seq,
            None,
            None,
            AgentSessionEventPayload::CompactionSummary {
                summary: "Compacted summary of turn 1".into(),
                replaced_through_seq: turn1_end_seq,
                surface_generation: 1,
            },
        ));
        let comp_end_seq = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            comp_end_seq,
            None,
            None,
            AgentSessionEventPayload::CompactionEnd {
                replaced_through_seq: turn1_end_seq,
                surface_generation: 1,
                status: AgentCompactionStatus::Completed,
                compaction_id: Some("cmp-post-1".into()),
                duration_ms: Some(50),
                reason: None,
                post_compaction_context: None,
            },
        ));
        append_turn(&mut events, "turn-2", "step-2", "msg-2", "later work", None);

        // Rewind turn-2 only (does NOT cross compaction at turn-1).
        let preview = build_rewind_preview(&events, "msg-2").unwrap();
        assert!(!preview.crosses_compaction);
        assert!(preview.keep_through_seq >= comp_end_seq);

        let rewind_seq = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            rewind_seq,
            None,
            None,
            AgentSessionEventPayload::SessionRewound {
                rewind_id: "rewind-post-compaction".into(),
                keep_through_seq: preview.keep_through_seq,
                target_message_seq: preview.target_message_seq,
                target_message_id: preview.target_message_id,
                target_turn_id: preview.target_turn_id,
                surface_generation: max_surface_generation(&events) + 1,
                file_rollback: None,
                unreverted_side_effect_count: 0,
            },
        ));

        let surface = derive_surface(&events).expect("surface must remain valid");
        assert_eq!(surface.generation, 2);
        assert_eq!(surface.replaced_through_seq, Some(turn1_end_seq));
        assert_eq!(surface.messages.len(), 1);
        match &surface.messages[0] {
            crate::agent_runtime::AgentSurfaceMessage::User { content, .. } => {
                assert_eq!(content, "Compacted summary of turn 1");
            }
            other => panic!("expected preserved compaction summary message, got {other:?}"),
        }

        // Subsequent turn and second compaction after the rewind must also validate cleanly.
        append_turn(
            &mut events,
            "turn-3",
            "step-3",
            "msg-3",
            "fresh follow-up",
            None,
        );
        let turn3_end_seq = events
            .iter()
            .rev()
            .find(|event| matches!(event.payload, AgentSessionEventPayload::TurnEnd { .. }))
            .unwrap()
            .seq;
        let comp2_seq = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            comp2_seq,
            None,
            None,
            AgentSessionEventPayload::CompactionSummary {
                summary: "Compacted summary of turns 1+3".into(),
                replaced_through_seq: turn3_end_seq,
                surface_generation: 3,
            },
        ));
        let comp2_end_seq = events.len() as u64;
        events.push(scoped_event(
            "sess-rewind",
            comp2_end_seq,
            None,
            None,
            AgentSessionEventPayload::CompactionEnd {
                replaced_through_seq: turn3_end_seq,
                surface_generation: 3,
                status: AgentCompactionStatus::Completed,
                compaction_id: Some("cmp-post-2".into()),
                duration_ms: Some(50),
                reason: None,
                post_compaction_context: None,
            },
        ));
        let surface2 =
            derive_surface(&events).expect("second compaction after rewind must validate");
        assert_eq!(surface2.generation, 3);
        assert_eq!(surface2.replaced_through_seq, Some(turn3_end_seq));
    }

    #[test]
    fn store_rewind_excludes_reverted_calls_from_persisted_side_effect_count() {
        let root = tempfile::tempdir().unwrap();
        let store = AgentSessionStore::default();
        store.configure(root.path().to_path_buf()).unwrap();
        store
            .create(crate::agent_runtime::CreateAgentSessionRequest {
                session_id: "sess-reverted-count".into(),
                task_id: "task-reverted".into(),
                goal: "goal".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: None,
                permission_mode: Some(AgentSessionPermissionMode::ScopedAutopilot),
                execution_surface: AgentExecutionSurface::Direct,
                success_criteria: Vec::new(),
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                None,
                None,
                AgentSessionEventPayload::AgentCreated {
                    agent_id: "agent-reverted".into(),
                    parent_agent_id: None,
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                None,
                None,
                AgentSessionEventPayload::AgentStatus {
                    status: AgentSessionStatus::Running,
                    reason: None,
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                None,
                AgentSessionEventPayload::TurnStart,
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::StepStart,
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::UserMessage {
                    message: AgentInboxMessage {
                        images: Vec::new(),
                        message_id: "msg-r1".into(),
                        client_submission_id: None,
                        content: "edit and run".into(),
                        source: AgentMessageSource::user(),
                        terminal_context: None,
                    },
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::ToolCall {
                    call: RecordedToolCall {
                        call_id: "call-file".into(),
                        provider_call_id: None,
                        name: "edit_file".into(),
                        native_name: None,
                        arguments: serde_json::json!({ "path": "a.txt" }),
                        title: None,
                        effect: Some(AgentSessionEffect::StateChange),
                        target: None,
                    },
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::ToolApproval {
                    request_id: "req-file".into(),
                    call_id: "call-file".into(),
                    approval_id: None,
                    status: super::super::AgentToolApprovalStatus::Approved,
                    risk: Some(AgentSessionEffect::StateChange),
                    reason: None,
                    expires_at_unix_ms: None,
                    prompt: None,
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::ToolExecution {
                    call_id: "call-file".into(),
                    status: super::super::AgentToolExecutionStatus::Dispatched,
                    idempotency: "no".into(),
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::ToolResult {
                    call_id: "call-file".into(),
                    name: "edit_file".into(),
                    status: AgentToolResultStatus::Completed,
                    summary: "edited".into(),
                    data: Some(serde_json::json!({ "checkpointId": "checkpoint-1" })),
                    duration_ms: Some(5),
                    evidence_refs: Vec::new(),
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::ToolCall {
                    call: RecordedToolCall {
                        call_id: "call-cmd".into(),
                        provider_call_id: None,
                        name: "run_terminal_command".into(),
                        native_name: None,
                        arguments: serde_json::json!({ "command": "echo hi" }),
                        title: None,
                        effect: Some(AgentSessionEffect::StateChange),
                        target: None,
                    },
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::ToolApproval {
                    request_id: "req-cmd".into(),
                    call_id: "call-cmd".into(),
                    approval_id: None,
                    status: super::super::AgentToolApprovalStatus::Approved,
                    risk: Some(AgentSessionEffect::StateChange),
                    reason: None,
                    expires_at_unix_ms: None,
                    prompt: None,
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::ToolExecution {
                    call_id: "call-cmd".into(),
                    status: super::super::AgentToolExecutionStatus::Dispatched,
                    idempotency: "no".into(),
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::ToolResult {
                    call_id: "call-cmd".into(),
                    name: "run_terminal_command".into(),
                    status: AgentToolResultStatus::Completed,
                    summary: "Direct command reached Exited.".into(),
                    data: None,
                    duration_ms: Some(5),
                    evidence_refs: Vec::new(),
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                Some("step-1".into()),
                AgentSessionEventPayload::StepEnd {
                    reason: "completed".into(),
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                Some("turn-1".into()),
                None,
                AgentSessionEventPayload::TurnEnd {
                    reason: "completed".into(),
                },
            )
            .unwrap();
        store
            .append(
                "sess-reverted-count",
                None,
                None,
                AgentSessionEventPayload::AgentStatus {
                    status: AgentSessionStatus::Idle,
                    reason: None,
                },
            )
            .unwrap();

        let reverted: HashSet<String> = ["call-file".to_string()].into_iter().collect();
        store
            .rewind(
                "sess-reverted-count",
                "msg-r1",
                Some(crate::agent_runtime::AgentRewindFileRollbackSummary {
                    mode: crate::agent_runtime::AgentRewindFileRollbackMode::Restored,
                    restored_count: 1,
                    skipped_conflict_count: 0,
                    failed_count: 0,
                }),
                Vec::new(),
                &reverted,
            )
            .unwrap();

        let events = store.all_events("sess-reverted-count").unwrap();
        let last = events.last().unwrap();
        match &last.payload {
            AgentSessionEventPayload::SessionRewound {
                unreverted_side_effect_count,
                ..
            } => {
                assert_eq!(*unreverted_side_effect_count, 1);
            }
            other => panic!("expected SessionRewound, got {other:?}"),
        }
    }
}
