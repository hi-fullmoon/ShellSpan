// These tests use the real session store and filesystem, without a model adapter.
#[test]
fn reasoning_only_stop_is_empty_but_length_and_refusal_keep_their_finish_reasons() {
    let mut response = ModelResponse {
        content: vec![ModelContentBlock::Reasoning {
            text: "Read the execution result before answering.".into(),
            provider_item: None,
        }],
        finish_reason: ModelFinishReason::Stop,
        usage: Default::default(),
        replay: None,
        replay_envelope: None,
    };
    assert!(!model_response_has_output(&response));
    for reason in [ModelFinishReason::Length, ModelFinishReason::ContentFilter] {
        response.finish_reason = reason;
        assert!(model_response_has_output(&response));
    }
}

#[test]
fn malformed_tool_markup_detector_matches_only_pure_leaked_tool_control_output() {
    let malformed_samples = [
        "]<]minimax[>[]<]minimax[>[ ]<]minimax[>[</tool_call>",
        "]<]minimax[>[]<]minimax[>",
        "</tool_call>",
        "</minimax:tool_call>",
        "[TOOL_CALLS]",
        "<|tool_call_end|>",
        "<tool_call>{\"name\":\"run_terminal_command\",\"arguments\":{\"command\":\"ls\"}}</tool_call>",
        "<minimax:tool_call>\n<invoke name=\"run_terminal_command\"><parameter name=\"command\">ls</parameter></invoke>\n</minimax:tool_call>",
        "<minimax:tool_call><invoke name=\"read_file\">",
        "<｜DSML｜function_calls><｜DSML｜invoke name=\"read_file\"></｜DSML｜invoke></｜DSML｜function_calls>",
        "<|tool_calls_section_begin|><|tool_call_begin|>functions.read_file:0<|tool_call_argument_begin|>{\"path\":\"a.rs\"}<|tool_call_end|><|tool_calls_section_end|>",
    ];
    for sample in malformed_samples {
        let response = ModelResponse {
            content: vec![
                ModelContentBlock::Reasoning {
                    text: "Now call the staging tool.".into(),
                    provider_item: None,
                },
                ModelContentBlock::Text {
                    text: sample.into(),
                },
            ],
            finish_reason: ModelFinishReason::Stop,
            usage: Default::default(),
            replay: None,
            replay_envelope: None,
        };
        assert!(
            model_response_is_malformed_tool_markup(&response),
            "expected malformed tool markup for: {sample}"
        );
    }

    let safe_samples = [
        "",
        "   \n\t ",
        "MiniMax",
        "[MiniMax]",
        "The model uses <tool_call>...</tool_call> internally.",
        "<minimax:tool_call> is MiniMax's internal tool wrapper tag.",
        "```xml\n<tool_call>{\"name\":\"ls\"}</tool_call>\n```",
        "`</tool_call>`",
        "<invoke>",
        "{}",
        "[]",
        "Done.\n</tool_call>",
        "<tool_call>{\"name\":\"ls\"}</tool_call>\nFinished checking.",
    ];
    for sample in safe_samples {
        let response = ModelResponse {
            content: vec![ModelContentBlock::Text {
                text: sample.into(),
            }],
            finish_reason: ModelFinishReason::Stop,
            usage: Default::default(),
            replay: None,
            replay_envelope: None,
        };
        assert!(
            !model_response_is_malformed_tool_markup(&response),
            "expected normal text (not malformed tool markup) for: {sample}"
        );
    }

    // Valid structured tool calls and Length/ContentFilter stops are never discarded.
    let with_tool_call = ModelResponse {
        content: vec![
            ModelContentBlock::Text {
                text: "]<]minimax[>[]<]minimax[>[</tool_call>".into(),
            },
            ModelContentBlock::ToolCall {
                call: crate::llm::types::ModelToolCall {
                    call_id: "call-1".into(),
                    provider_call_id: Some("call-1".into()),
                    name: "read_file".into(),
                    arguments: serde_json::json!({"path": "README.md"}),
                },
            },
        ],
        finish_reason: ModelFinishReason::ToolCalls,
        usage: Default::default(),
        replay: None,
        replay_envelope: None,
    };
    assert!(!model_response_is_malformed_tool_markup(&with_tool_call));

    for reason in [ModelFinishReason::Length, ModelFinishReason::ContentFilter] {
        let bounded = ModelResponse {
            content: vec![ModelContentBlock::Text {
                text: "]<]minimax[>[]<]minimax[>[</tool_call>".into(),
            }],
            finish_reason: reason,
            usage: Default::default(),
            replay: None,
            replay_envelope: None,
        };
        assert!(!model_response_is_malformed_tool_markup(&bounded));
    }
}

#[test]
fn incremental_loop_counts_match_full_history_for_long_and_alternating_turns() {
    for period in 1..=5 {
        let mut progress = super::super::driver_progress::LoopProgress::default();
        let mut events = Vec::new();
        for index in 0..80 {
            let step = repeated_step(
                &format!("step-{index}"),
                &format!("call-{index}"),
                &format!("observation-{}", index % period),
                index == 40,
                index * 10,
            );
            for event in &step {
                progress.observe(event);
            }
            events.extend(step);
            assert_eq!(
                progress.counts("turn-1").1,
                repeated_tool_step_streak_bounded(&events, "turn-1", usize::MAX),
                "period={period}, step={index}"
            );
        }
        assert_eq!(progress.counts("other-turn"), (0, 0));
        let before = progress.counts("turn-1");
        progress.observe(&event(1_000, AgentSessionEventPayload::SessionResumed {}));
        assert_eq!(progress.counts("turn-1"), before);
    }
    let mut progress = super::super::driver_progress::LoopProgress::default();
    let mut events = Vec::new();
    for index in 0..12 {
        let step = file_edit_step(
            index,
            if index % 2 == 0 { "a.rs" } else { "b.rs" },
            index == 10,
        );
        for event in &step {
            progress.observe(event);
        }
        events.extend(step);
        assert_eq!(
            progress.counts("turn-1").0,
            failed_file_edit_streak(&events, "turn-1")
        );
    }
}

#[tokio::test]
async fn bounded_writer_pressure_leaves_the_async_scheduler_responsive() {
    let (_root, sink) = persisted_stream();
    let sessions = sink.sessions.clone();
    let (entered, ready) = tokio::sync::oneshot::channel();
    let (release, held) = std::sync::mpsc::channel();
    let guard = tokio::task::spawn_blocking(move || {
        sessions.read_events("stream-test", |_| {
            let _ = entered.send(());
            let _ = held.recv();
        })
    });
    ready.await.unwrap();

    // Under disk lock contention, emitting below the queued-bytes cap must stay
    // non-blocking rather than stalling the caller or Tokio's async scheduler.
    let sample = include_str!("../driver_metrics.rs").repeat(32);
    for _ in 0..8 {
        sink.emit(StreamDelta::Text {
            index: 0,
            text: sample.clone(),
        })
        .expect("bounded non-blocking emit should succeed below memory cap");
    }

    // A concurrent flush fences on the blocked writer inside spawn_blocking,
    // leaving async timers responsive while the store lock is held.
    let flush_sink = Arc::clone(&sink);
    let mut flush_task = tokio::spawn(async move { flush_sink.flush_async(false).await });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert!(!flush_task.is_finished());

    release.send(()).unwrap();
    guard.await.unwrap().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), &mut flush_task)
        .await
        .expect("flush must finish once store lock is released")
        .unwrap()
        .unwrap();
    assert!(!persisted_text(&sink.sessions).is_empty());

    // Re-hold the store lock and verify pushing past the 16 MiB queued-bytes
    // cap fails fast with backpressure instead of blocking or growing unboundedly.
    let sessions = sink.sessions.clone();
    let (entered2, ready2) = tokio::sync::oneshot::channel();
    let (release2, held2) = std::sync::mpsc::channel();
    let guard2 = tokio::task::spawn_blocking(move || {
        sessions.read_events("stream-test", |_| {
            let _ = entered2.send(());
            let _ = held2.recv();
        })
    });
    ready2.await.unwrap();

    let large_chunk = "stream payload line\n".repeat(32 * 1024);
    let mut backpressure_error = None;
    for _ in 0..48 {
        if let Err(error) = sink.emit(StreamDelta::Text {
            index: 0,
            text: large_chunk.clone(),
        }) {
            backpressure_error = Some(error);
            break;
        }
    }
    let error = backpressure_error.expect("exceeding writer queue cap must trigger backpressure");
    assert!(
        error.message.contains("backpressure limit exceeded"),
        "unexpected error: {}",
        error.message
    );

    release2.send(()).unwrap();
    guard2.await.unwrap().unwrap();
}

#[tokio::test]
async fn committed_loop_projection_survives_restart_and_rejected_batches() {
    let (root, sink) = persisted_stream();
    let source = include_str!("../driver_metrics.rs");
    for index in 0..8 {
        let step_id = format!("step-{}", index + 1);
        if index > 0 {
            sink.sessions
                .append(
                    "stream-test",
                    Some("turn-1".into()),
                    Some(step_id.clone()),
                    AgentSessionEventPayload::StepStart,
                )
                .unwrap();
        }
        let mut payloads: Vec<_> = repeated_step(
            &step_id,
            &format!("call-{index}"),
            source,
            false,
            index * 10,
        )
        .into_iter()
        .map(|event| AgentScopedPayload {
            turn_id: event.turn_id,
            step_id: event.step_id,
            payload: event.payload,
        })
        .collect();
        payloads.insert(
            1,
            AgentScopedPayload {
                turn_id: Some("turn-1".into()),
                step_id: Some(step_id.clone()),
                payload: AgentSessionEventPayload::ToolApproval {
                    request_id: "request-1".into(),
                    call_id: format!("call-{index}"),
                    approval_id: None,
                    status: super::super::AgentToolApprovalStatus::Approved,
                    risk: None,
                    reason: Some("sessionRuntimeAuthorized".into()),
                    expires_at_unix_ms: None,
                    prompt: None,
                },
            },
        );
        payloads.insert(
            2,
            AgentScopedPayload {
                turn_id: Some("turn-1".into()),
                step_id: Some(step_id),
                payload: AgentSessionEventPayload::ToolExecution {
                    call_id: format!("call-{index}"),
                    status: super::super::AgentToolExecutionStatus::Dispatched,
                    idempotency: "yes".into(),
                },
            },
        );
        sink.sessions.append_batch("stream-test", payloads).unwrap();
        assert_eq!(
            sink.sessions
                .loop_progress_counts("stream-test", "turn-1")
                .unwrap(),
            (0, index as usize + 1)
        );
    }
    let reopened = AgentSessionStore::default();
    reopened.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(
        reopened
            .loop_progress_counts("stream-test", "turn-1")
            .unwrap(),
        (0, 8)
    );
    assert!(reopened
        .append_batch(
            "stream-test",
            vec![
                AgentScopedPayload {
                    turn_id: Some("turn-1".into()),
                    step_id: Some("step-9".into()),
                    payload: AgentSessionEventPayload::StepEnd {
                        reason: "completed".into()
                    }
                },
                AgentScopedPayload {
                    turn_id: Some("turn-1".into()),
                    step_id: Some("step-9".into()),
                    payload: AgentSessionEventPayload::StepEnd {
                        reason: String::new()
                    }
                },
            ]
        )
        .is_err());
    assert_eq!(
        reopened
            .loop_progress_counts("stream-test", "turn-1")
            .unwrap(),
        (0, 8)
    );
}

#[test]
fn loop_recovery_is_durable_and_new_user_input_renews_it() {
    let (root, sink) = persisted_stream();
    let reason = Some("noProgress: repeated tool cycle".to_string());
    assert!(recover_loop_if_possible(
        &sink.sessions,
        "stream-test",
        "turn-1",
        reason.clone(),
        false
    )
    .unwrap()
    .is_none());
    assert!(sink
        .sessions
        .loop_recovery_used("stream-test", "turn-1")
        .unwrap());
    let reopened = AgentSessionStore::default();
    reopened.configure(root.path().to_path_buf()).unwrap();
    assert!(reopened
        .loop_recovery_used("stream-test", "turn-1")
        .unwrap());
    assert_eq!(
        recover_loop_if_possible(&reopened, "stream-test", "turn-1", reason.clone(), false)
            .unwrap(),
        reason
    );
    reopened
        .read_events("stream-test", |events| {
            let messages: Vec<_> = events
                .iter()
                .filter_map(|event| match &event.payload {
                    AgentSessionEventPayload::UserMessage { message }
                        if message.source.label == "loop-recovery" =>
                    {
                        Some(message)
                    }
                    _ => None,
                })
                .collect();
            assert_eq!(messages.len(), 1);
            assert!(messages[0]
                .content
                .contains("materially different approach"));
        })
        .unwrap();
    reopened
        .append(
            "stream-test",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::UserMessage {
                message: AgentInboxMessage {
                    message_id: "new-instruction".into(),
                    client_submission_id: None,
                    content: "Use a different approach".into(),
                    source: AgentMessageSource::user(),
                    images: Vec::new(),
                    terminal_context: None,
                },
            },
        )
        .unwrap();
    assert!(!reopened
        .loop_recovery_used("stream-test", "turn-1")
        .unwrap());
}

fn persisted_stream() -> (tempfile::TempDir, Arc<DurableModelStreamSink>) {
    let root = tempfile::tempdir().unwrap();
    let sessions = AgentSessionStore::default();
    sessions.configure(root.path().to_path_buf()).unwrap();
    sessions
        .create(super::super::CreateAgentSessionRequest {
            session_id: "stream-test".into(),
            task_id: "stream-test".into(),
            goal: "Review agent loop".into(),
            parent_session_id: None,
            continued_from_session_id: None,
            target: None,
            permission_mode: None,
            execution_surface: super::super::AgentExecutionSurface::Direct,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
        })
        .unwrap();
    sessions
        .append(
            "stream-test",
            Some("turn-1".into()),
            None,
            AgentSessionEventPayload::TurnStart,
        )
        .unwrap();
    sessions
        .append(
            "stream-test",
            Some("turn-1".into()),
            Some("step-1".into()),
            AgentSessionEventPayload::StepStart,
        )
        .unwrap();
    (
        root,
        Arc::new(DurableModelStreamSink {
            writer: super::super::stream_writer::StreamWriter::new(
                sessions.clone(),
                "stream-test".into(),
            )
            .unwrap(),
            sessions,
            turn_id: "turn-1".into(),
            step_id: "step-1".into(),
            request_id: "request-1".into(),
            collected: Arc::new(Mutex::new(PartialContentAccumulator::default())),
            cancellation: tokio_util::sync::CancellationToken::new(),
            pending: Mutex::new(StreamBatch::default()),
            dirty: std::sync::atomic::AtomicBool::new(false),
        }),
    )
}

fn persisted_text(sessions: &AgentSessionStore) -> String {
    sessions
        .read_events("stream-test", |events| {
            events
                .iter()
                .filter_map(|event| match &event.payload {
                    AgentSessionEventPayload::AssistantChunk {
                        text_delta: Some(text),
                        ..
                    } => Some(text.as_str()),
                    _ => None,
                })
                .collect()
        })
        .unwrap()
}

#[tokio::test]
async fn stream_redaction_expansion_preserves_bounded_deltas_and_reopens() {
    let (root, sink) = persisted_stream();
    let command = format!("{} token=a", "中".repeat(1_300));
    let initial = serde_json::to_string(&serde_json::json!({"command": command})).unwrap();
    let command = format!(
        "{}{} token=a",
        "中".repeat(1_300),
        "x".repeat(MAX_AGENT_STREAM_DELTA_BYTES - initial.len())
    );
    let source = serde_json::to_string(&serde_json::json!({"command": command})).unwrap();
    assert_eq!(source.len(), MAX_AGENT_STREAM_DELTA_BYTES);
    let expected = crate::redaction::redact_sensitive_text(&source);
    assert!(expected.len() > MAX_AGENT_STREAM_DELTA_BYTES);
    sink.emit(StreamDelta::Text {
        index: 0,
        text: source.clone(),
    })
    .unwrap();
    sink.emit(StreamDelta::Reasoning {
        index: 1,
        text: source.clone(),
    })
    .unwrap();
    sink.emit(StreamDelta::ToolCall {
        index: 2,
        call_id: Some("call-1".into()),
        name_delta: Some("run_command".into()),
        arguments_delta: Some(source.clone()),
    })
    .unwrap();
    sink.flush_async(true).await.unwrap();

    let events = sink.sessions.all_events("stream-test").unwrap();
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut tool_indices = Vec::new();
    for (seq, event) in events.iter().enumerate() {
        assert_eq!(event.seq, seq as u64);
        if let AgentSessionEventPayload::AssistantChunk {
            text_delta,
            reasoning_delta,
            tool_call_delta,
            ..
        } = &event.payload
        {
            for delta in [text_delta.as_deref(), reasoning_delta.as_deref()]
                .into_iter()
                .flatten()
            {
                assert!(delta.len() <= MAX_AGENT_STREAM_DELTA_BYTES);
                assert_eq!(crate::redaction::redact_sensitive_text(delta), delta);
            }
            text.push_str(text_delta.as_deref().unwrap_or_default());
            reasoning.push_str(reasoning_delta.as_deref().unwrap_or_default());
            if let Some(delta) = tool_call_delta {
                tool_indices.push(delta.index);
                assert!(
                    delta.arguments_delta.is_none()
                        && delta.call_id.is_none()
                        && delta.name_delta.is_none()
                );
            }
        }
    }
    assert_eq!(text, expected);
    assert_eq!(reasoning, expected);
    assert_eq!(tool_indices, [2]);
    // Redaction applies only to the durable copy, not the model's in-memory output.
    assert_eq!(
        sink.collected.lock().unwrap().content(),
        [
            AgentAssistantContentBlock::Text {
                text: source.clone()
            },
            AgentAssistantContentBlock::Reasoning {
                text: source,
                provider_item: None
            },
        ]
    );
    let reopened = AgentSessionStore::default();
    reopened.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(reopened.all_events("stream-test").unwrap(), events);
    let log = std::fs::read_to_string(root.path().join("agent-runtime/sessions/stream-test.jsonl"))
        .unwrap();
    assert!(!log.contains("token=a"));
}

#[tokio::test]
async fn stream_large_tool_arguments_only_persist_the_tool_intent_once() {
    let (root, sink) = persisted_stream();
    let input = serde_json::json!({"command": include_str!("../driver_metrics.rs").repeat(8)});
    let arguments = serde_json::to_string(&input).unwrap();
    assert!(arguments.len() > MAX_AGENT_STREAM_DELTA_BYTES * 4);
    sink.emit(StreamDelta::ToolCall {
        index: 0,
        call_id: Some("call-large".into()),
        name_delta: Some("run_command".into()),
        arguments_delta: None,
    })
    .unwrap();
    for part in [" \n", arguments.as_str(), "\n "] {
        sink.emit(StreamDelta::ToolCall {
            index: 0,
            call_id: None,
            name_delta: None,
            arguments_delta: Some(part.into()),
        })
        .unwrap();
    }
    sink.flush_async(true).await.unwrap();
    let reopened = AgentSessionStore::default();
    reopened.configure(root.path().to_path_buf()).unwrap();
    let events = reopened.all_events("stream-test").unwrap();
    assert_eq!(events, sink.sessions.all_events("stream-test").unwrap());
    let mut indices = Vec::new();
    for event in events {
        if let AgentSessionEventPayload::AssistantChunk {
            tool_call_delta: Some(delta),
            ..
        } = event.payload
        {
            indices.push(delta.index);
            assert!(
                delta.arguments_delta.is_none()
                    && delta.call_id.is_none()
                    && delta.name_delta.is_none()
            );
        }
    }
    assert_eq!(indices, [0]);
}

#[tokio::test]
async fn stream_redaction_holds_open_credentials_across_durable_flushes() {
    let (root, sink) = persisted_stream();
    let source = [
        "已检查。 Authorization: Bear",
        "er ",
        "local-header-material\n-----BEGIN PRIVATE ",
        "KEY-----\nlocal-key-material\n-----END PRIVATE KEY-----\n完成。",
    ];
    let expected = crate::redaction::redact_sensitive_text(&source.concat());
    let published = Arc::new(Mutex::new(Vec::new()));
    let observed = published.clone();
    sink.sessions
        .set_publisher(Arc::new(move |event| {
            observed.lock().unwrap().push(event.clone())
        }))
        .unwrap();
    for (i, part) in source.into_iter().enumerate() {
        sink.emit(StreamDelta::Text {
            index: 0,
            text: part.into(),
        })
        .unwrap();
        sink.emit(StreamDelta::Reasoning {
            index: 1,
            text: part.into(),
        })
        .unwrap();
        sink.flush_async(false).await.unwrap();
        if i == 0 {
            assert!(persisted_text(&sink.sessions).contains("已检查。"));
        }
    }
    sink.flush_async(true).await.unwrap();
    let events = published.lock().unwrap();
    assert_eq!(persisted_text(&sink.sessions), expected);
    let mut reasoning = String::new();
    for event in events.iter() {
        if let AgentSessionEventPayload::AssistantChunk {
            reasoning_delta: Some(delta),
            ..
        } = &event.payload
        {
            reasoning.push_str(delta);
        }
    }
    assert_eq!(reasoning, expected);
    let log = std::fs::read_to_string(root.path().join("agent-runtime/sessions/stream-test.jsonl"))
        .unwrap();
    assert!(!log.contains("local-header-material") && !log.contains("local-key-material"));
}

#[tokio::test]
async fn stream_batches_preserve_real_source_text_and_reopen_from_disk() {
    let (root, sink) = persisted_stream();
    let source = include_str!("../driver_metrics.rs");
    for ch in source.chars() {
        sink.emit(StreamDelta::Text {
            index: 0,
            text: ch.to_string(),
        })
        .unwrap();
    }
    assert!(persisted_text(&sink.sessions).is_empty());
    sink.flush_async(true).await.unwrap();
    assert_eq!(persisted_text(&sink.sessions), source);
    let chunks = sink
        .sessions
        .read_events("stream-test", |events| {
            events
                .iter()
                .filter(|event| {
                    matches!(
                        event.payload,
                        AgentSessionEventPayload::AssistantChunk { .. }
                    )
                })
                .count()
        })
        .unwrap();
    assert_eq!(chunks, source.len().div_ceil(MAX_AGENT_STREAM_DELTA_BYTES));
    let reopened = AgentSessionStore::default();
    reopened.configure(root.path().to_path_buf()).unwrap();
    assert_eq!(persisted_text(&reopened), source);
    assert!(sink
        .emit(StreamDelta::Text {
            index: 0,
            text: source.into()
        })
        .is_err());
}

#[tokio::test]
async fn stream_cancellation_flushes_accepted_text_and_rejects_late_output() {
    let (_root, sink) = persisted_stream();
    let source = include_str!("../driver_metrics.rs");
    sink.emit(StreamDelta::Text {
        index: 0,
        text: source.into(),
    })
    .unwrap();
    sink.cancellation.cancel();
    assert!(sink
        .emit(StreamDelta::Text {
            index: 0,
            text: source.into()
        })
        .is_err());
    sink.flush_async(true).await.unwrap();
    assert_eq!(persisted_text(&sink.sessions), source);
}

#[tokio::test]
async fn stream_storage_failure_is_sticky_and_does_not_publish_uncommitted_text() {
    let (root, sink) = persisted_stream();
    let log = root.path().join("agent-runtime/sessions/stream-test.jsonl");
    let moved = log.with_extension("saved");
    sink.emit(StreamDelta::Text {
        index: 0,
        text: include_str!("../driver_metrics.rs").into(),
    })
    .unwrap();
    std::fs::rename(&log, &moved).unwrap();
    assert!(sink.flush_async(false).await.is_err());
    std::fs::rename(&moved, &log).unwrap();
    assert!(sink.flush_async(true).await.is_err());
    assert!(persisted_text(&sink.sessions).is_empty());
}

#[tokio::test]
async fn stream_buffer_applies_backpressure_and_preserves_utf8_and_block_order() {
    let (_root, sink) = persisted_stream();
    let source = include_str!("../driver_metrics.rs");
    let mut expected = String::new();
    while expected.len() < STREAM_BATCH_MAX_BYTES * 2 {
        sink.emit(StreamDelta::Text {
            index: 0,
            text: source.into(),
        })
        .unwrap();
        expected.push_str(source);
        assert!(sink.pending.lock().unwrap().bytes <= STREAM_BATCH_MAX_BYTES);
    }
    // A size-triggered flush enqueues work; wait for that work without flushing
    // the remaining partial batch, then verify that it really reached disk.
    let queued = Arc::clone(&sink);
    tokio::task::spawn_blocking(move || queued.writer.fence())
        .await
        .unwrap()
        .unwrap();
    assert!(!persisted_text(&sink.sessions).is_empty());
    sink.emit(StreamDelta::Reasoning {
        index: 1,
        text: "审核结束".into(),
    })
    .unwrap();
    sink.emit(StreamDelta::Text {
        index: 2,
        text: "已验证".into(),
    })
    .unwrap();
    expected.push_str("已验证");
    sink.flush_async(true).await.unwrap();
    assert_eq!(persisted_text(&sink.sessions), expected);
    let events = sink.sessions.all_events("stream-test").unwrap();
    assert!(
        matches!(&events[events.len()-2].payload, AgentSessionEventPayload::AssistantChunk { reasoning_delta: Some(text), .. } if text == "审核结束")
    );
    for event in events {
        if let AgentSessionEventPayload::AssistantChunk {
            text_delta: Some(text),
            ..
        } = event.payload
        {
            assert!(text.len() <= MAX_AGENT_STREAM_DELTA_BYTES);
        }
    }
}
