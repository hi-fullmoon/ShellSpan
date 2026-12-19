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
            "restarted nginx"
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
            .rewind("sess-store", "msg-store-1", None, Vec::new())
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
}
