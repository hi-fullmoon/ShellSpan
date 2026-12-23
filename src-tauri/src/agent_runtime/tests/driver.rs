    use super::*;
    include!("driver_stream.rs");
    include!("task_token_budget.rs");
    include!("task_plan_context.rs");
    include!("task_context.rs");

    #[test]
    fn diagnostic_transport_metadata_does_not_reset_progress_but_evidence_does() {
        let observed = serde_json::json!({
            "collectedAtUnixMs": 1, "collectionStartedAtUnixMs": 1,
            "collectionCompletedAtUnixMs": 2, "evidenceRef": "first", "nativeCallId": "native-first",
            "data": {"status": "active", "timestampUnixUs": 100, "durationMs": 1}
        });
        let mut repeated = observed.clone();
        repeated["collectedAtUnixMs"] = 3.into();
        repeated["collectionStartedAtUnixMs"] = 3.into();
        repeated["collectionCompletedAtUnixMs"] = 4.into();
        repeated["evidenceRef"] = "next".into();
        repeated["nativeCallId"] = "native-next".into();
        repeated["data"]["durationMs"] = 2.into();
        assert_eq!(
            normalize_tool_data(&observed),
            normalize_tool_data(&repeated)
        );
        repeated["data"]["timestampUnixUs"] = 200.into();
        assert_ne!(
            normalize_tool_data(&observed),
            normalize_tool_data(&repeated)
        );
    }

    #[test]
    fn output_recovery_count_survives_successful_steps_but_is_scoped_to_turn() {
        let events = [
            ("turn-1", "outputLimitContinuation"),
            ("turn-1", "toolsCompleted"),
            ("turn-2", "outputLimitContinuation"),
            ("turn-1", "outputLimitContinuation"),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, (turn, reason))| {
            let mut record = event(
                index as u64,
                AgentSessionEventPayload::StepEnd {
                    reason: reason.into(),
                },
            );
            record.turn_id = Some(turn.into());
            record
        })
        .collect::<Vec<_>>();
        assert_eq!(output_limit_continuation_count(&events[..2], "turn-1"), 1);
        assert_eq!(output_limit_continuation_count(&events, "turn-1"), 2);
        assert_eq!(output_limit_continuation_count(&events, "turn-2"), 1);
        assert_eq!(output_limit_continuation_count(&events, "turn-3"), 0);
    }

    #[test]
    fn settled_plan_failures_do_not_force_another_completion_attempt() {
        use super::super::AgentPlanStepStatus::{Blocked, Completed, Failed, InProgress, Pending};

        let plan = |turn: &str, statuses: &[super::super::AgentPlanStepStatus]| {
            let mut recorded = event(
                1,
                AgentSessionEventPayload::TaskPlan {
                    version: 1,
                    steps: statuses
                        .iter()
                        .enumerate()
                        .map(|(index, status)| super::super::AgentPlanStep {
                            id: format!("step-{index}"),
                            title: format!("Step {index}"),
                            status: *status,
                            detail: None,
                            evidence_refs: Vec::new(),
                        })
                        .collect(),
                },
            );
            recorded.turn_id = Some(turn.into());
            recorded
        };
        for statuses in [
            vec![Completed, Completed, Blocked, Completed],
            vec![Failed],
            vec![Blocked, Failed],
        ] {
            let events = vec![plan("current", &statuses)];
            assert!(incomplete_plan_for_turn(&events, "current"));
            assert!(!plan_needs_completion_check(&events, "current"));
        }
        for status in [Pending, InProgress] {
            let events = vec![plan("current", &[Blocked, status])];
            assert!(incomplete_plan_for_turn(&events, "current"));
            assert!(plan_needs_completion_check(&events, "current"));
        }
        let events = vec![
            plan("current", &[InProgress]),
            plan("current", &[Completed, Blocked]),
            plan("other-turn", &[Pending]),
        ];
        assert!(!plan_needs_completion_check(&events, "current"));
        assert!(!incomplete_plan_for_turn(&events, "missing-turn"));
        assert!(!plan_needs_completion_check(&[], "current"));
        assert!(!incomplete_plan_for_turn(
            &[plan("current", &[Completed])],
            "current"
        ));
    }

    #[test]
    fn unlimited_root_steps_keep_execution_protections() {
        let config = AgentDriverConfig::default();
        assert_eq!(config.step_limit_for(None), None);
        assert!(config.max_identical_tool_steps > 0);
        assert_eq!(
            no_progress_from_counts((0, config.max_identical_tool_steps - 1), config),
            None
        );
        assert!(
            no_progress_from_counts((0, config.max_identical_tool_steps), config)
                .unwrap()
                .starts_with("noProgress:")
        );
        assert!(config.max_turns_per_session > 0);
        assert!(config.max_active_duration_ms > 0);
        assert!(config.max_model_stream_duration_ms > 0);
        assert!(config.network_recovery_window_ms > 0);
        assert!(config.network_recovery_max_attempts > 0);
    }

    #[test]
    fn root_and_delegated_step_budgets_have_distinct_settlements() {
        let config = AgentDriverConfig::default();
        assert_eq!(config.max_steps_per_turn, None);
        assert!(step_budget_reason(8, true).starts_with("stepBudgetReached:"));
        assert!(step_budget_reason(4, false).starts_with("stepLimitExceeded:"));
        let mut child = super::super::AgentSubagentSession {
            descriptor_id: "budget-child".into(),
            parent_task_id: "budget-parent".into(),
            role: super::super::AgentSubagentRole::General,
            continuable: true,
            depth: 1,
            inheritance: super::super::AgentSubagentInheritance::Blank,
            capability_scope: super::super::AgentCapabilityScope {
                tool_names: Vec::new(),
                effects: Vec::new(),
                target_ids: Vec::new(),
            },
            target_scope: Vec::new(),
            budget: super::super::AgentSubagentBudget {
                max_steps_per_turn: Some(8),
                max_turns: 3,
                max_tool_calls: Some(12),
                max_tokens: Some(16_000),
                timeout_ms: 60_000,
            },
            provider: Some(super::super::AgentSubagentModel {
                route_id: "budget-route".into(),
                model_id: "budget-model".into(),
                reasoning_effort: None,
                route_revision: None,
            }),
        };
        assert_eq!(config.step_limit_for(Some(&child)), Some(8));
        for (configured, expected) in [(4, 4), (16, 8)] {
            let bounded = AgentDriverConfig {
                max_steps_per_turn: Some(configured),
                ..config
            };
            assert_eq!(bounded.step_limit_for(None), Some(configured));
            assert_eq!(bounded.step_limit_for(Some(&child)), Some(expected));
        }
        child.budget.max_steps_per_turn = None;
        assert_eq!(config.step_limit_for(Some(&child)), Some(50));
        let bounded = AgentDriverConfig {
            max_steps_per_turn: Some(16),
            ..config
        };
        assert_eq!(bounded.step_limit_for(Some(&child)), Some(16));
        let wider_host = AgentDriverConfig {
            max_steps_per_turn: Some(64),
            ..config
        };
        assert_eq!(wider_host.step_limit_for(Some(&child)), Some(50));
        child.budget.max_steps_per_turn = Some(64);
        assert_eq!(config.step_limit_for(Some(&child)), Some(64));
        child.budget.max_steps_per_turn = None;
        assert!(no_progress_from_counts((0, config.max_identical_tool_steps), config).is_some());
        assert!(step_budget_recoverable(None));
        assert!(step_budget_recoverable(Some(&child)));
        let usage_events = vec![event(
            current_unix_ms().unwrap(),
            AgentSessionEventPayload::RequestUsage {
                request_id: "budget-request".into(),
                usage: super::super::AgentTokenUsage {
                    total_tokens: Some(16_000_001),
                    ..Default::default()
                },
                finish_reason: super::super::AgentStopReason::Stop,
            },
        )];
        assert_eq!(
            subagent_budget_failure(Some(&child), &usage_events).unwrap(),
            Some("subagentTokenBudgetExceeded: maximum 16000 tokens".into())
        );
        child.budget.max_tokens = None;
        assert_eq!(
            subagent_budget_failure(Some(&child), &usage_events).unwrap(),
            None
        );
        child.continuable = false;
        assert_eq!(config.step_limit_for(Some(&child)), Some(16));
        child.budget.max_steps_per_turn = Some(8);
        assert_eq!(config.step_limit_for(Some(&child)), Some(8));
        assert!(!step_budget_recoverable(Some(&child)));
        let events = vec![event(1_000, AgentSessionEventPayload::TurnStart)];
        assert!(!child_budget_requires_handoff(
            Some(&child),
            &events,
            "turn",
            1_001
        ));
        assert!(child_budget_requires_handoff(
            Some(&child),
            &events,
            "turn",
            49_000
        ));
        assert!(!child_budget_requires_handoff(
            None, &events, "turn", 49_000
        ));
        for status in [
            super::super::AgentPlanStepStatus::Completed,
            super::super::AgentPlanStepStatus::Pending,
            super::super::AgentPlanStepStatus::Blocked,
        ] {
            let mut with_plan = events.clone();
            let mut plan = event(
                2_000,
                AgentSessionEventPayload::TaskPlan {
                    version: 1,
                    steps: vec![super::super::AgentPlanStep {
                        id: "check".into(),
                        title: "Check remaining work".into(),
                        status,
                        detail: None,
                        evidence_refs: Vec::new(),
                    }],
                },
            );
            plan.turn_id = Some("turn".into());
            with_plan.push(plan);
            assert_eq!(
                child_budget_requires_handoff(Some(&child), &with_plan, "turn", 49_000),
                status != super::super::AgentPlanStepStatus::Completed,
            );
            assert!(child_budget_requires_handoff(
                Some(&child),
                &with_plan,
                "next-turn",
                49_000
            ));
        }
    }

    #[test]
    fn child_budget_notice_counts_the_current_request_and_reserves_handoff() {
        let notice = step_budget_notice(8, 6, false);
        assert!(notice.contains("step 6 of 8; 2 further model steps"));
        assert!(notice.contains("Do not claim unfinished work is complete"));
        assert!(!notice.contains("Tool calls are disabled for this final step"));

        let final_notice = step_budget_notice(8, 8, true);
        assert!(final_notice.contains("0 further model steps"));
        assert!(final_notice.contains("Tool calls are disabled for this final step"));

        let budget = super::super::AgentSubagentBudget {
            max_steps_per_turn: Some(8),
            max_turns: 1,
            max_tool_calls: None,
            max_tokens: None,
            timeout_ms: 300_000,
        };
        let usage = super::super::subagent::ChildBudgetUsage {
            reported_tokens: 120,
            tool_calls: 2,
            turns: 1,
            elapsed_ms: 500,
        };
        let reminder = child_budget_reminder_message(Some(8), 8, true, &budget, &usage);
        assert!(reminder.starts_with("[Runtime budget reminder"));
        assert!(reminder.contains("Tool calls are disabled for this final step"));
        assert!(reminder.contains("120 / unlimited provider-reported total tokens"));
    }

    #[test]
    fn child_cumulative_budget_warns_before_each_hard_boundary() {
        let budget = super::super::AgentSubagentBudget {
            max_steps_per_turn: Some(8),
            max_turns: 1,
            max_tool_calls: Some(10),
            max_tokens: Some(32_000),
            timeout_ms: 300_000,
        };
        for (tokens, calls, elapsed, warning) in [
            (25_599, 7, 239_999, false),
            (25_600, 0, 0, true),
            (0, 8, 0, true),
            (0, 0, 240_000, true),
            (33_000, 11, 300_001, true),
        ] {
            let notice = child_cumulative_budget_notice(
                &budget,
                &super::super::subagent::ChildBudgetUsage {
                    reported_tokens: tokens,
                    tool_calls: calls,
                    turns: 1,
                    elapsed_ms: elapsed,
                },
            );
            assert_eq!(notice.contains("A cumulative limit is near"), warning);
            assert!(notice.contains("/ 32000 provider-reported total tokens"));
            assert!(notice.contains("missing provider usage is unknown"));
            assert!(notice.contains("never reset on continuation"));
        }
        let unlimited = super::super::AgentSubagentBudget {
            max_tokens: None,
            ..budget
        };
        let mut usage = super::super::subagent::ChildBudgetUsage {
            reported_tokens: u64::MAX,
            tool_calls: 0,
            turns: 1,
            elapsed_ms: 0,
        };
        let notice = child_cumulative_budget_notice(&unlimited, &usage);
        assert!(notice.contains("/ unlimited provider-reported total tokens"));
        assert!(!notice.contains("A cumulative limit is near"));
        usage.tool_calls = 8;
        assert!(child_budget_near_limit(&unlimited, &usage));
        usage.tool_calls = 0;
        usage.elapsed_ms = 240_000;
        assert!(child_budget_near_limit(&unlimited, &usage));
        let unlimited_tools = super::super::AgentSubagentBudget {
            max_tool_calls: None,
            ..unlimited
        };
        usage.tool_calls = u32::MAX;
        usage.elapsed_ms = 0;
        let notice = child_cumulative_budget_notice(&unlimited_tools, &usage);
        assert!(notice.contains("/ unlimited admitted tool calls"));
        assert!(!notice.contains("A cumulative limit is near"));
        usage.elapsed_ms = 240_000;
        assert!(child_budget_near_limit(&unlimited_tools, &usage));
    }

    fn event(
        time_unix_ms: u64,
        payload: AgentSessionEventPayload,
    ) -> super::super::AgentSessionEvent {
        super::super::AgentSessionEvent {
            version: super::super::AGENT_SESSION_EVENT_VERSION,
            session_id: "budget-test".into(),
            seq: time_unix_ms,
            time_unix_ms,
            turn_id: None,
            step_id: None,
            payload,
        }
    }

    #[test]
    fn task_budget_excludes_waiting_and_idle_time_and_resets_on_explicit_resume() {
        let events = vec![
            event(
                100,
                AgentSessionEventPayload::AgentStatus {
                    status: AgentSessionStatus::Running,
                    reason: None,
                },
            ),
            event(
                200,
                AgentSessionEventPayload::AgentStatus {
                    status: AgentSessionStatus::Waiting,
                    reason: None,
                },
            ),
            event(
                1_000,
                AgentSessionEventPayload::AgentStatus {
                    status: AgentSessionStatus::Running,
                    reason: None,
                },
            ),
            event(
                1_200,
                AgentSessionEventPayload::AgentStatus {
                    status: AgentSessionStatus::Idle,
                    reason: None,
                },
            ),
            event(
                1_300,
                AgentSessionEventPayload::RequestContext {
                    request_id: "request-1".into(),
                    input_tokens: Some(40),
                    context_window: None,
                    request_budget: None,
                    system_tokens: None,
                    tool_schema_tokens: None,
                    message_tokens: None,
                    surface_generation: 0,
                    limited: None,
                    omitted_messages: None,
                },
            ),
            event(
                1_400,
                AgentSessionEventPayload::RequestUsage {
                    request_id: "request-1".into(),
                    usage: AgentTokenUsage {
                        output_tokens: Some(10),
                        ..AgentTokenUsage::default()
                    },
                    finish_reason: AgentStopReason::Stop,
                },
            ),
        ];
        assert_eq!(active_duration_ms(&events, 10_000), 300);
        assert_eq!(consumed_model_tokens(&events), 50);
        let mut metrics = super::super::driver_metrics::DriverMetrics::default();
        for recorded in &events {
            metrics.observe(recorded);
        }
        assert_eq!(metrics.model_tokens, consumed_model_tokens(&events));
        assert_eq!(
            metrics.active_duration_ms(10_000),
            active_duration_ms(&events, 10_000)
        );
        let mut resumed = events;
        resumed.push(event(10_100, AgentSessionEventPayload::SessionResumed {}));
        metrics.observe(resumed.last().unwrap());
        assert_eq!(metrics.model_tokens, 0);
        assert_eq!(metrics.active_duration_ms(10_200), 0);
        assert_eq!(active_duration_ms(&resumed, 10_200), 0);
        assert_eq!(consumed_model_tokens(&resumed), 0);
    }

    #[test]
    fn turn_active_duration_resets_per_turn_and_live_clock_ignores_wall_clock_sleep_jumps() {
        use std::time::{Duration, Instant};

        let mut metrics = super::super::driver_metrics::DriverMetrics::default();
        let base_instant = Instant::now();

        let turn1_start = event(1_000, AgentSessionEventPayload::TurnStart);
        let run1 = event(
            1_000,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Running,
                reason: None,
            },
        );
        // Simulate a 9.5-hour wall-clock jump (system sleep) while monotonic uptime only moved 50ms.
        let idle1 = event(
            1_000 + 34_200_000,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Idle,
                reason: Some("stoppedByUser".into()),
            },
        );
        let turn1_end = event(
            1_000 + 34_200_000,
            AgentSessionEventPayload::TurnEnd {
                reason: "cancelled".into(),
            },
        );

        metrics.observe_live(&turn1_start, base_instant);
        metrics.observe_live(&run1, base_instant);
        metrics.observe_live(&idle1, base_instant + Duration::from_millis(50));
        metrics.observe_live(&turn1_end, base_instant + Duration::from_millis(50));

        assert_eq!(
            metrics.turn_active_duration_ms_at(
                1_000 + 34_200_000,
                Some(base_instant + Duration::from_millis(50)),
            ),
            50
        );
        assert_eq!(
            metrics.active_duration_ms_at(
                1_000 + 34_200_000,
                Some(base_instant + Duration::from_millis(50)),
            ),
            50
        );

        // Starting a new turn resets per-turn active duration while keeping cumulative session active_ms.
        let turn2_start = event(1_000 + 34_205_000, AgentSessionEventPayload::TurnStart);
        let run2 = event(
            1_000 + 34_205_000,
            AgentSessionEventPayload::AgentStatus {
                status: AgentSessionStatus::Running,
                reason: None,
            },
        );
        metrics.observe_live(&turn2_start, base_instant + Duration::from_millis(100));
        metrics.observe_live(&run2, base_instant + Duration::from_millis(100));

        assert_eq!(
            metrics.turn_active_duration_ms_at(
                1_000 + 34_205_020,
                Some(base_instant + Duration::from_millis(120)),
            ),
            20
        );
        assert_eq!(
            metrics.active_duration_ms_at(
                1_000 + 34_205_020,
                Some(base_instant + Duration::from_millis(120)),
            ),
            70
        );

        let config = AgentDriverConfig {
            max_active_duration_ms: 60,
            ..AgentDriverConfig::default()
        };
        assert_eq!(
            check_task_budget(
                &metrics,
                config,
                None,
                Some(base_instant + Duration::from_millis(120)),
            )
            .unwrap(),
            None
        );
        let child = super::super::AgentSubagentSession {
            descriptor_id: "desc-1".into(),
            parent_task_id: "task-1".into(),
            role: super::super::AgentSubagentRole::Explorer,
            continuable: false,
            depth: 1,
            inheritance: super::super::AgentSubagentInheritance::Blank,
            capability_scope: super::super::AgentCapabilityScope {
                tool_names: Vec::new(),
                effects: Vec::new(),
                target_ids: Vec::new(),
            },
            target_scope: Vec::new(),
            budget: super::super::AgentSubagentBudget {
                max_steps_per_turn: Some(8),
                max_turns: 3,
                max_tool_calls: Some(12),
                max_tokens: Some(16_000),
                timeout_ms: 60_000,
            },
            provider: None,
        };
        assert!(matches!(
            check_task_budget(
                &metrics,
                config,
                Some(&child),
                Some(base_instant + Duration::from_millis(120)),
            )
            .unwrap(),
            Some(TaskBudgetOutcome::Fail(reason)) if reason.starts_with("taskActiveTimeExceeded:")
        ));
        assert!(matches!(
            check_task_budget(
                &metrics,
                config,
                None,
                Some(base_instant + Duration::from_millis(165)),
            )
            .unwrap(),
            Some(TaskBudgetOutcome::Pause(reason)) if reason.starts_with("activeTimeBudgetReached:")
        ));
    }

    fn repeated_step(
        step_id: &str,
        call_id: &str,
        output: &str,
        user_input: bool,
        at: u64,
    ) -> Vec<super::super::AgentSessionEvent> {
        let mut payloads = Vec::new();
        if user_input {
            payloads.push(AgentSessionEventPayload::UserMessage {
                message: AgentInboxMessage {
                    images: Vec::new(),
                    message_id: format!("message-{step_id}"),
                    client_submission_id: None,
                    content: "check again".into(),
                    source: AgentMessageSource::user(),
                    terminal_context: None,
                },
            });
        }
        payloads.extend([
            AgentSessionEventPayload::ToolCall {
                call: super::super::RecordedToolCall {
                    call_id: call_id.into(),
                    provider_call_id: None,
                    name: "run_terminal_command".into(),
                    native_name: Some("exec_command".into()),
                    arguments: serde_json::json!({"command": "df -h"}),
                    title: None,
                    effect: None,
                    target: None,
                },
            },
            AgentSessionEventPayload::ToolResult {
                call_id: call_id.into(),
                name: "run_terminal_command".into(),
                status: super::super::AgentToolResultStatus::Completed,
                summary: "command completed".into(),
                data: Some(serde_json::json!({
                    "stdout": output,
                    "callId": call_id,
                    "processHandle": format!("process-{call_id}"),
                })),
                duration_ms: Some(10),
                evidence_refs: vec![format!("evidence-{call_id}")],
            },
            AgentSessionEventPayload::StepEnd {
                reason: "toolsCompleted".into(),
            },
        ]);
        payloads
            .into_iter()
            .enumerate()
            .map(|(index, payload)| {
                let mut event = event(at + index as u64, payload);
                event.turn_id = Some("turn-1".into());
                event.step_id = Some(step_id.into());
                event
            })
            .collect()
    }

    #[test]
    fn changed_file_edit_arguments_allow_recovery_attempts() {
        let mut events = Vec::new();
        for index in 0..3 {
            events.extend(file_edit_step(index, "index.html", false));
            events.extend(repeated_step(
                &format!("read-step-{index}"),
                &format!("read-{index}"),
                "unchanged",
                false,
                100,
            ));
        }
        assert_eq!(failed_file_edit_streak(&events, "turn-1"), 3);
        assert!(no_progress_reason(&events, "turn-1", AgentDriverConfig::default()).is_none());
        assert_eq!(failed_file_edit_streak(&events, "other-turn"), 0);

        // A completed edit on a different file cannot hide these failures.
        events.extend(file_edit_step(3, "other.html", true));
        assert_eq!(failed_file_edit_streak(&events, "turn-1"), 3);
        events.extend(file_edit_step(4, "index.html", true));
        assert_eq!(failed_file_edit_streak(&events, "turn-1"), 0);
        assert!(no_progress_reason(&events, "turn-1", AgentDriverConfig::default()).is_none());
    }

    #[test]
    fn rejected_patch_preparation_counts_but_permission_denials_do_not() {
        let mut events = Vec::new();
        for (index, summary) in [
            "apply_patch produces no change",
            "apply_patch diff is invalid: missing hunk",
            "apply_patch digest precondition failed",
        ]
        .into_iter()
        .enumerate()
        {
            let mut step = file_edit_step(index, "index.html", false);
            for event in &mut step {
                if let AgentSessionEventPayload::ToolResult {
                    status,
                    summary: message,
                    ..
                } = &mut event.payload
                {
                    *status = super::super::AgentToolResultStatus::Rejected;
                    *message = summary.into();
                }
            }
            events.extend(step);
        }
        assert!(no_progress_reason(&events, "turn-1", AgentDriverConfig::default()).is_none());
        for event in &mut events {
            if let AgentSessionEventPayload::ToolResult { summary, .. } = &mut event.payload {
                *summary = "Tool not started: permission denied".into();
            }
        }
        assert_eq!(failed_file_edit_streak(&events, "turn-1"), 0);
    }

    #[test]
    fn file_edit_failures_reset_only_on_verified_changes_or_user_input() {
        let mut events = file_edit_step(0, "index.html", false);
        events.extend(file_edit_step(1, "index.html", false));
        for (applied, verified, before, after) in [
            (false, false, "before", "after"), // dry run
            (true, true, "before", "before"),  // legacy no-op success
            (true, false, "before", "after"),  // unverified write
        ] {
            let mut step = file_edit_step(2, "index.html", true);
            for event in &mut step {
                if let AgentSessionEventPayload::ToolResult { data, .. } = &mut event.payload {
                    *data = Some(serde_json::json!({
                        "applied": applied, "verified": verified,
                        "files": [{ "beforeSha256": before, "afterSha256": after }]
                    }));
                }
            }
            events.extend(step);
            assert_eq!(failed_file_edit_streak(&events, "turn-1"), 2);
        }
        events.extend(repeated_step("steer", "read-steer", "unchanged", true, 200));
        assert_eq!(failed_file_edit_streak(&events, "turn-1"), 0);

        // Whole-file writes share the failure count with patches to the same path.
        events.extend(file_edit_step(4, "index.html", false));
        let mut write = file_edit_step(5, "index.html", false);
        for event in &mut write {
            if let AgentSessionEventPayload::ToolCall { call } = &mut event.payload {
                call.name = "write_file".into();
                call.arguments = serde_json::json!({ "path": "index.html", "content": "next" });
            }
        }
        events.extend(write);
        assert_eq!(failed_file_edit_streak(&events, "turn-1"), 2);
    }

    fn file_edit_step(
        index: usize,
        path: &str,
        changed: bool,
    ) -> Vec<super::super::AgentSessionEvent> {
        let call_id = format!("edit-{index}");
        let payloads = [
            AgentSessionEventPayload::ToolCall {
                call: super::super::RecordedToolCall {
                    call_id: call_id.clone(),
                    provider_call_id: None,
                    name: "apply_patch".into(),
                    native_name: None,
                    arguments: serde_json::json!({
                        "patch": diffy::create_patch("before\n", &format!("after-{index}\n")).to_string(),
                        "preconditions": [{ "path": path, "sha256": "0".repeat(64) }]
                    }),
                    title: None,
                    effect: None,
                    target: None,
                },
            },
            AgentSessionEventPayload::ToolResult {
                call_id,
                name: "apply_patch".into(),
                status: if changed {
                    super::super::AgentToolResultStatus::Completed
                } else {
                    super::super::AgentToolResultStatus::Failed
                },
                summary: if changed {
                    "Applied patch".into()
                } else {
                    "apply_patch digest precondition failed".into()
                },
                data: changed.then(|| {
                    serde_json::json!({
                        "applied": true, "verified": true,
                        "files": [{ "beforeSha256": "0".repeat(64), "afterSha256": "1".repeat(64) }]
                    })
                }),
                duration_ms: None,
                evidence_refs: Vec::new(),
            },
            AgentSessionEventPayload::StepEnd {
                reason: "toolsCompleted".into(),
            },
        ];
        payloads
            .into_iter()
            .map(|payload| {
                let mut record = event(index as u64, payload);
                record.turn_id = Some("turn-1".into());
                record.step_id = Some(format!("edit-step-{index}"));
                record
            })
            .collect()
    }

    #[test]
    fn repeated_tool_streak_resets_on_new_observation_or_user_input() {
        let mut events = repeated_step("step-1", "call-1", "80%", false, 10);
        events.extend(repeated_step("step-2", "call-2", "80%", false, 20));
        assert_eq!(repeated_tool_step_streak(&events, "turn-1"), 2);
        events.extend(repeated_step("step-3", "call-3", "81%", false, 30));
        assert_eq!(repeated_tool_step_streak(&events, "turn-1"), 1);
        events.extend(repeated_step("step-4", "call-4", "81%", true, 40));
        assert_eq!(repeated_tool_step_streak(&events, "turn-1"), 1);
    }

    #[test]
    fn plan_updates_do_not_reset_repetition() {
        let mut events = Vec::new();
        let mut alternating = Vec::new();
        for version in 1..=7 {
            let steps = vec![super::super::AgentPlanStep {
                id: "review".into(),
                title: "Review agent loop".into(),
                status: if version == 7 {
                    super::super::AgentPlanStepStatus::Completed
                } else {
                    super::super::AgentPlanStepStatus::InProgress
                },
                detail: None,
                evidence_refs: Vec::new(),
            }];
            let call_id = format!("plan-{version}");
            let mut step = repeated_step(
                &format!("step-{version}"),
                &call_id,
                "",
                false,
                version * 10,
            );
            for event in &mut step {
                match &mut event.payload {
                    AgentSessionEventPayload::ToolCall { call } => {
                        call.name = "update_plan".into();
                        call.arguments =
                            serde_json::json!({"steps": steps, "planVersion": version});
                    }
                    AgentSessionEventPayload::ToolResult {
                        name,
                        summary,
                        data,
                        ..
                    } => {
                        *name = "update_plan".into();
                        *summary = format!("Updated task plan (version {version})");
                        *data = Some(serde_json::json!({"planVersion": version}));
                    }
                    _ => {}
                }
            }
            let plan = super::super::AgentSessionEvent {
                payload: AgentSessionEventPayload::TaskPlan { version, steps },
                ..step[0].clone()
            };
            step.insert(1, plan);
            alternating.extend(step.clone());
            alternating.extend(repeated_step(
                &format!("read-step-{version}"),
                &format!("read-{version}"),
                "unchanged",
                false,
                version * 10 + 5,
            ));
            events.extend(step);
            assert_eq!(
                repeated_tool_step_streak(&events, "turn-1"),
                version as usize
            );
            if version == 6 {
                assert!(
                    no_progress_reason(&events, "turn-1", AgentDriverConfig::default()).is_some()
                );
                assert!(
                    no_progress_reason(&alternating, "turn-1", AgentDriverConfig::default())
                        .is_some()
                );
            }
        }
        assert!(no_progress_reason(&events, "turn-1", AgentDriverConfig::default()).is_some());
    }

    #[test]
    fn model_error_reasons_preserve_typed_terminal_classes() {
        for (kind, prefix) in [
            (NormalizedModelErrorKind::ContextTooLarge, "contextTooLarge"),
            (
                NormalizedModelErrorKind::Authentication,
                "authenticationFailed",
            ),
            (NormalizedModelErrorKind::RateLimited, "rateLimited"),
            (NormalizedModelErrorKind::Terminal, "providerFailure"),
        ] {
            assert!(
                model_error_reason(&NormalizedModelError::new(kind, "failure"), 1, 3, 0,)
                    .starts_with(prefix)
            );
        }

        let mut output_limit = NormalizedModelError::new(
            NormalizedModelErrorKind::Terminal,
            "AI provider reached the configured output token limit",
        );
        output_limit.code = Some("OUTPUT_LIMIT".into());
        let reason = model_error_reason(&output_limit, 1, 3, 0);
        assert!(reason.starts_with("outputLimit:"));
        assert!(reason.contains("code=OUTPUT_LIMIT"));
    }

    #[test]
    fn interrupted_stream_accumulator_preserves_reasoning_and_text_order() {
        let mut partial = PartialContentAccumulator::default();
        partial.push_reasoning(0, "checked constraints");
        partial.push_text(1, "partial answer");
        assert_eq!(
            partial.content(),
            vec![
                AgentAssistantContentBlock::Reasoning {
                    text: "checked constraints".into(),
                    provider_item: None,
                },
                AgentAssistantContentBlock::Text {
                    text: "partial answer".into(),
                },
            ]
        );
    }

    #[test]
    fn stream_chunks_stay_within_the_session_limit_without_splitting_utf8() {
        let input = format!(
            "{}思考内容{}",
            "a".repeat(MAX_AGENT_STREAM_DELTA_BYTES - 2),
            "b".repeat(MAX_AGENT_STREAM_DELTA_BYTES)
        );
        let chunks = utf8_chunks(&input, MAX_AGENT_STREAM_DELTA_BYTES);

        assert!(chunks.len() >= 3);
        assert!(chunks
            .iter()
            .all(|chunk| !chunk.is_empty() && chunk.len() <= MAX_AGENT_STREAM_DELTA_BYTES));
        assert_eq!(chunks.concat(), input);
    }

    #[test]
    fn model_tools_for_does_not_expose_app_control_tools_in_local_sandboxed_root_sessions() {
        let mut sandbox_target = super::super::AgentSessionTarget {
            kind: "local".into(),
            target_id: "workbench-ai".into(),
            session_id: "workbench-ai".into(),
            label: Some("Project".into()),
            profile_id: None,
            host: None,
            port: None,
            username: None,
            cwd: Some("/tmp/sandbox".into()),
            root_path: None,
            local_root: Some("/tmp/sandbox".into()),
            source_root: Some("/Users/dev/repo".into()),
            remote_sandbox_required: None,
            local_sandbox_required: Some(super::super::LocalSandboxKind::MacNono),
        };
        let scope = super::super::AgentCapabilityScope {
            tool_names: vec!["read_file".into(), "run_terminal_command".into()],
            effects: vec![super::super::AgentSessionEffect::ReadOnly],
            target_ids: vec!["workbench-ai".into()],
        };

        let entry = super::super::registry::AgentEntry::new_for_test(
            "agent-workspace-project-sandbox".into(),
            Some(scope),
            None,
        );

        let sandboxed = model_tools_for(&entry, Some(&sandbox_target), false, false);
        assert!(sandboxed.iter().all(|tool| !tool.name.starts_with("app_")));

        sandbox_target.local_sandbox_required = None;
        let unsandboxed = model_tools_for(&entry, Some(&sandbox_target), false, false);
        assert!(unsandboxed.iter().any(|tool| tool.name.starts_with("app_")));
    }
