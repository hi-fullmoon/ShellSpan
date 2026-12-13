use super::*;

#[test]
fn command_lifecycle_reports_ordered_metadata_from_shell_control() {
    let broker = TerminalSessionBroker::phase5_enabled_for_test(4096);
    let transport = "display-command-observer";
    broker
        .attach_transport(
            transport,
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap();
    broker
        .register_integration_channel(transport, "integration", TerminalShellKind::Bash)
        .unwrap();
    let observe = |event| {
        broker
            .accept_integration_event(transport, "integration", event)
            .unwrap()
    };
    observe(TerminalIntegrationControlEvent::Ready {
        shell: TerminalShellKind::Bash,
    });
    let mut previous = 0;
    for exit_code in [0, 7] {
        observe(TerminalIntegrationControlEvent::CommandStart {
            command_line: "false".into(),
            cwd: "/tmp".into(),
        });
        std::thread::sleep(Duration::from_millis(3));
        observe(TerminalIntegrationControlEvent::CommandEnd {
            exit_code,
            cwd: "/tmp".into(),
        });
        let events = broker.take_display_command_events(transport).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!((events[0].phase, events[1].phase), ("running", "completed"));
        assert_eq!(events[0].command_id, events[1].command_id);
        assert!(events[0].command_id > previous);
        previous = events[0].command_id;
        assert_eq!(events[0].started_at, events[1].started_at);
        assert_eq!(events[1].exit_code, Some(exit_code));
        assert!(events[1].duration_ms.unwrap() > 0);
        let exported = serde_json::to_string(&events).unwrap();
        assert!(!exported.contains("false"));
        assert!(broker
            .take_display_command_events(transport)
            .unwrap()
            .is_empty());
    }
}

#[test]
fn prompt_markers_do_not_acknowledge_unconsumed_interactive_input() {
    let broker = TerminalSessionBroker::phase5_enabled_for_test(4096);
    broker
        .attach_transport(
            "handoff",
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap();
    broker
        .register_integration_channel("handoff", "integration", TerminalShellKind::Bash)
        .unwrap();
    let observe = |event| {
        broker
            .accept_integration_event("handoff", "integration", event)
            .unwrap()
    };
    let start_prompt =
        || observe(TerminalIntegrationControlEvent::PromptStart { cwd: "/tmp".into() });
    let end_prompt = || observe(TerminalIntegrationControlEvent::PromptEnd);
    observe(TerminalIntegrationControlEvent::Ready {
        shell: TerminalShellKind::Bash,
    });
    start_prompt();
    end_prompt();
    broker
        .acquire_agent_interactive_lease("handoff", "agent", "task", "interactive")
        .unwrap();
    let send = |kind, bytes: &[u8]| {
        broker
            .admit_terminal_input(
                "handoff",
                TerminalBrokerInputSource::Agent {
                    agent_session_id: "agent".into(),
                    task_id: "task".into(),
                    operation_id: "interactive".into(),
                },
                kind,
                bytes,
                || Ok(()),
            )
            .unwrap()
    };
    let acknowledged = || {
        let state = broker.snapshot(Some("handoff")).unwrap().session.unwrap();
        assert!(state.prompt_ready);
        state.prompt_next_input_sequence == state.next_input_sequence
    };
    send(TerminalInputKind::Text, b"pwd");
    send(TerminalInputKind::Key, b"\r");
    // Both frames from an earlier prompt can arrive after queuing Enter.
    start_prompt();
    end_prompt();
    assert!(!acknowledged());
    observe(TerminalIntegrationControlEvent::CommandStart {
        command_line: "pwd".into(),
        cwd: "/tmp".into(),
    });
    observe(TerminalIntegrationControlEvent::CommandEnd {
        exit_code: 0,
        cwd: "/tmp".into(),
    });
    start_prompt();
    end_prompt();
    assert!(acknowledged());
    start_prompt();
    send(TerminalInputKind::Text, b"pwd");
    end_prompt();
    assert!(!acknowledged());
}

#[test]
fn display_snapshot_uses_visible_output_and_preserves_the_alternate_screen() {
    let broker = TerminalSessionBroker::enabled_for_test(8, 4096, 4096);
    let transport = "bound-local-terminal";
    let binding = broker
        .attach_transport(
            transport,
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(40, 8),
        )
        .unwrap()
        .unwrap();
    let read = || {
        broker.terminal_display_snapshot(
            transport,
            &binding.terminal_session_id,
            binding.terminal_generation,
        )
    };
    broker
        .observe_raw_output(transport, b"raw-only control channel")
        .unwrap();
    let covered = broker
        .observe_display_output(transport, "\x1b[32mReady\x1b[0m\r\n$ ")
        .unwrap()
        .unwrap();
    broker
        .observe_display_output(transport, "\x1b[?1049hManual editor\x1b[3;4H\x1b[?104")
        .unwrap();
    let snapshot = read().unwrap();
    let mut restored = vt100::Parser::new(snapshot.rows as u16, snapshot.columns as u16, 0);
    restored.process(snapshot.contents.as_bytes());
    assert!(restored.screen().alternate_screen());
    assert!(restored.screen().contents().contains("Manual editor"));
    assert_eq!(restored.screen().cursor_position(), (2, 3));
    assert!(!snapshot.contents.contains("raw-only"));
    assert_eq!(snapshot.through_sequence, 2);
    let tail = broker
        .observe_display_output(transport, "9lcontinued")
        .unwrap()
        .unwrap();
    restored.process(tail.text.as_bytes());
    assert!(!restored.screen().alternate_screen());
    assert!(restored.screen().contents().contains("Ready"));
    assert_eq!(tail.sequence, snapshot.through_sequence + 1);
    broker
        .close_transport(
            transport,
            TerminalGenerationCloseReason::TransportDisconnected,
        )
        .unwrap();
    assert!(read().is_err());
    if let Ok(destination) = std::env::var("SHELLSPAN_TERMINAL_DISPLAY_TEST_OUT") {
        let file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(destination)
            .unwrap();
        let closed = crate::models::ClosedEvent {
            session_id: transport.into(),
            identity: None,
            reason: Some("transport disconnected".into()),
            reason_kind: crate::models::ClosedReasonKind::TransportDisconnect,
            retryable: true,
        };
        serde_json::to_writer_pretty(
            file,
            &serde_json::json!({"binding": {
                "terminalSessionId": binding.terminal_session_id,
                "terminalGeneration": binding.terminal_generation,
            }, "snapshot": snapshot, "covered": covered, "tail": tail, "closed": closed}),
        )
        .unwrap();
    }
}
use crate::terminal_screen::TerminalScreenBuffer;

#[test]
fn raw_acceptance_observation_keeps_original_bytes_and_all_input_gates_unchanged() {
    // Broker projection data only, not a claim of PTY/App execution.
    let broker = TerminalSessionBroker::enabled_for_test(8, 1024, 1024);
    attached(&broker, "raw-observer");
    broker
        .observe_raw_output("raw-observer", &[0, 0xe2, 0x82])
        .unwrap();
    let before = broker.snapshot(Some("raw-observer")).unwrap();
    let raw = broker.acceptance_raw_output("raw-observer").unwrap();
    assert!(raw.complete_from_start);
    assert!(raw.capture_complete_from_start);
    assert_eq!(raw.captured_bytes, [0, 0xe2, 0x82]);
    assert!(!raw.capture_truncated);
    assert_eq!(raw.frames[0].bytes, [0, 0xe2, 0x82]);
    assert_eq!(raw.frames[0].sequence, 1);
    assert_eq!(raw.frames[0].byte_offset, 0);
    assert_eq!(raw.next_output_sequence, 2);
    assert_eq!(raw.next_byte_offset, 3);
    assert_eq!(broker.snapshot(Some("raw-observer")).unwrap(), before);
    assert_eq!(broker.acceptance_raw_output("raw-observer").unwrap(), raw);
    assert_eq!(before.session.as_ref().unwrap().input_mode, InputMode::Raw);
    assert!(before.session.unwrap().native_peer_profile.is_none());
    broker
        .close_transport("raw-observer", TerminalGenerationCloseReason::UserClosed)
        .unwrap();
    let closed = broker.acceptance_raw_output("raw-observer").unwrap();
    assert!(!closed.open);
    assert!(closed.captured_bytes.is_empty() && closed.frames.is_empty());
    assert!(!closed.capture_complete_from_start);
    assert_eq!(closed.captured_frame_count, 1);
    assert_eq!(closed.captured_byte_count, 3);
    assert_eq!(closed.next_output_sequence, 2);
    assert_eq!(closed.next_byte_offset, 3);
}

#[test]
fn raw_acceptance_reports_eviction_and_refuses_a_retired_generation() {
    let broker = TerminalSessionBroker::enabled_for_test(1, 16, 16);
    attached(&broker, "old-raw");
    broker.observe_raw_output("old-raw", b"old").unwrap();
    broker.observe_raw_output("old-raw", &[0xff]).unwrap();
    let raw = broker.acceptance_raw_output("old-raw").unwrap();
    assert!(!raw.complete_from_start);
    assert!(raw.capture_complete_from_start);
    assert_eq!(raw.captured_bytes, [b'o', b'l', b'd', 0xff]);
    assert_eq!(raw.captured_frame_count, 2);
    assert_eq!(raw.captured_byte_count, 4);
    assert_eq!(raw.frames[0].sequence, 2);
    assert_eq!(raw.frames[0].byte_offset, 3);
    assert_eq!(raw.frames[0].bytes, [0xff]);
    broker
        .attach_transport(
            "new-raw",
            Some("old-raw"),
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        broker.acceptance_raw_output("old-raw").unwrap_err(),
        "TERMINAL_BROKER_STALE_GENERATION"
    );
}

#[test]
fn raw_acceptance_never_claims_a_truncated_session_capture_is_complete() {
    // Actual Broker projection semantics, not PTY/App acceptance evidence.
    let broker = TerminalSessionBroker::enabled_for_test(1, 16, 3);
    attached(&broker, "truncated-raw");
    broker.observe_raw_output("truncated-raw", b"old").unwrap();
    broker.observe_raw_output("truncated-raw", &[0xff]).unwrap();
    let before = broker.snapshot(Some("truncated-raw")).unwrap();
    let raw = broker.acceptance_raw_output("truncated-raw").unwrap();
    assert!(raw.capture_truncated);
    assert!(!raw.capture_complete_from_start);
    assert!(!raw.complete_from_start);
    assert_eq!(raw.captured_bytes, b"old");
    assert_eq!(raw.captured_byte_count, 4);
    assert_eq!(raw.next_byte_offset, 4);
    assert_eq!(broker.snapshot(Some("truncated-raw")).unwrap(), before);
}

#[test]
fn acceptance_capture_is_opt_in_read_only_and_does_not_advance_input_cursor() {
    let mut record = SessionRecord::open(
        "capture-terminal".into(),
        1,
        "capture-transport".into(),
        TerminalTransportKind::LocalPty,
        TerminalGeometry::new(80, 24),
        false,
    );
    let operation = Arc::new(TerminalCommandOperation::new(
        "capture-terminal".into(),
        1,
        "capture-operation".into(),
        "fixture".into(),
        None,
        1,
        1024,
        Arc::new(TerminalRolloutCounters::default()),
    ));
    record.active_command = Some(operation.clone());
    let before = record.snapshot().unwrap();
    let before_operation = operation.snapshot().unwrap();
    {
        let mut data = operation.lock().unwrap();
        // Projection fixture bytes, not native input or lifecycle receipts.
        data.capture = vec![0, 0xff, b'T'];
        data.native_capture = Some(crate::terminal_command::capture::CaptureFence::new(
            "unit-private-request",
        ));
    }
    let observed = record.snapshot().unwrap();
    assert_eq!(before.input_observation, observed.input_observation);
    assert_eq!(before.next_input_sequence, observed.next_input_sequence);
    assert_eq!(before.lease, observed.lease);
    assert_eq!(before_operation.phase, operation.snapshot().unwrap().phase);
    assert_eq!(record.snapshot().unwrap(), observed);
    let json = serde_json::to_value(&observed).unwrap();
    #[cfg(all(feature = "native-input-acceptance", debug_assertions))]
    {
        let capture = observed.acceptance_command_capture.unwrap();
        assert_eq!(capture.bytes, [0, 0xff, b'T']);
        assert_eq!(capture.operation_id, "capture-operation");
        assert_eq!(capture.command_id, before_operation.command_id);
        assert!(capture.capture_open && capture.native_fence_registered);
        assert!(!capture.native_fence_complete && !capture.truncated);
        assert_eq!(
            json["acceptanceCommandCapture"]["bytes"],
            serde_json::json!([0, 255, 84])
        );
        let text = json.to_string();
        assert!(!text.contains("unit-private-request"));
    }
    #[cfg(not(all(feature = "native-input-acceptance", debug_assertions)))]
    assert!(json.get("acceptanceCommandCapture").is_none());
}

#[test]
fn result_observation_is_atomic_and_never_promotes_unfinished_projection_inputs() {
    // Projection-only unit data, not native receipts or proof of execution.
    let operation = Arc::new(TerminalCommandOperation::new(
        "result-terminal".into(),
        1,
        "result-operation".into(),
        "echo fixture".into(),
        None,
        1,
        1024,
        Arc::new(TerminalRolloutCounters::default()),
    ));
    assert!(operation
        .snapshot_for_result()
        .unwrap()
        .command_observation
        .is_none());
    operation.lock().unwrap().native_protocol = true;
    let writer = operation.clone();
    let updater = std::thread::spawn(move || {
        for revision in 1..2000 {
            let mut data = writer.lock().unwrap();
            data.revision = revision;
            data.source_may_be_enqueued = revision % 2 == 0;
        }
    });
    for _ in 0..2000 {
        let snapshot = operation.snapshot_for_result().unwrap();
        let observation = snapshot.command_observation.unwrap();
        assert_eq!(observation.legacy_revision, snapshot.revision);
        assert_eq!(observation.operation_id, snapshot.operation_id);
        assert_eq!(observation.command_id, snapshot.command_id);
        assert_eq!(observation.phase, snapshot.phase);
        assert_eq!(observation.may_have_submitted, snapshot.may_have_submitted);
        assert_eq!(
            observation.execution_evidence,
            TerminalCommandExecutionEvidence::Unknown
        );
        assert!(!observation.full_input_confirmed && !observation.submission_intent_durable);
    }
    updater.join().unwrap();
}

#[test]
fn result_observation_survives_view_retirement_and_keeps_job_control_source_hidden() {
    // A local view-lifetime model; no synthetic completion or native proof.
    let operation = Arc::new(TerminalCommandOperation::new(
        "result-terminal".into(),
        1,
        "result-operation".into(),
        "private control fixture".into(),
        None,
        1,
        1024,
        Arc::new(TerminalRolloutCounters::default()),
    ));
    {
        let mut data = operation.lock().unwrap();
        data.native_protocol = true;
        data.plan.method = crate::terminal_command::state::ExecutionMethod::NativeJobControl;
    }
    let mut record = SessionRecord::open(
        "result-terminal".into(),
        1,
        "result-transport".into(),
        TerminalTransportKind::LocalPty,
        TerminalGeometry::new(80, 24),
        false,
    );
    record.active_command = Some(operation.clone());
    let captured = operation.snapshot_for_result().unwrap();
    record.active_command = None;
    drop(operation);
    assert!(record
        .snapshot()
        .unwrap()
        .input_observation
        .active_command
        .is_none());
    let observation = captured.command_observation.unwrap();
    assert_eq!(observation.operation_id, "result-operation");
    assert!(observation.display_source.is_none());
    assert!(observation.no_auto_replay);
    assert_eq!(
        observation.execution_evidence,
        TerminalCommandExecutionEvidence::Unknown
    );
}

#[test]
fn complete_snapshot_cursor_covers_gate_lease_and_durable_facts_without_changing_legacy_revision() {
    // Pure public-projection inputs, not native receipts or proof of execution.
    let mut record = SessionRecord::open(
        "cursor-terminal".into(),
        1,
        "cursor-transport".into(),
        TerminalTransportKind::LocalPty,
        TerminalGeometry::new(80, 24),
        false,
    );
    let sequence = |record: &SessionRecord| {
        record
            .snapshot()
            .unwrap()
            .input_observation
            .snapshot_sequence
    };
    let initial = sequence(&record);
    assert_eq!(sequence(&record), initial);
    record.command_input_pending = true;
    let pending = sequence(&record);
    assert!(pending > initial);
    assert_eq!(sequence(&record), pending);
    record.native_recovery_required = true;
    let recovery = sequence(&record);
    assert!(recovery > pending);
    record.native_clear_pending = Some(("operation".into(), None, 1, true));
    let clearing = sequence(&record);
    assert!(clearing > recovery);
    record.lease = Some(user_lease(2));
    let lease = sequence(&record);
    assert!(lease > clearing);
    let operation = Arc::new(TerminalCommandOperation::new(
        "cursor-terminal".into(),
        1,
        "cursor-operation".into(),
        "printf source".into(),
        None,
        1,
        1024,
        Arc::new(TerminalRolloutCounters::default()),
    ));
    record.active_command = Some(operation.clone());
    let active = sequence(&record);
    assert!(active > lease);
    let revision = operation.snapshot().unwrap().revision;
    let journal = SubmissionJournal::temporary();
    operation.record_submission_intent(&journal).unwrap();
    let durable = sequence(&record);
    assert!(durable > active);
    assert_eq!(
        operation.snapshot().unwrap().revision,
        revision,
        "durable facts must not depend on legacy phase revision"
    );
    assert!(
        record
            .snapshot()
            .unwrap()
            .input_observation
            .active_command
            .unwrap()
            .submission_intent_durable
    );
    record.active_command = None;
    let retired = sequence(&record);
    assert!(retired > durable);
    assert_eq!(sequence(&record), retired);
    let after = record.snapshot().unwrap();
    assert!(after.input_observation.native_recovery_required);
    assert!(after.input_observation.command_input_pending);
}

#[test]
fn input_observation_never_infers_execution_from_legacy_state_or_local_settlement() {
    for requested in [
        TerminalCommandRequestedSettlement::Cancelled,
        TerminalCommandRequestedSettlement::TimedOut,
        TerminalCommandRequestedSettlement::TakenOver,
    ] {
        let operation = TerminalCommandOperation::new(
            "observation-terminal".into(),
            1,
            "observation-operation".into(),
            "export API_KEY=private-source".into(),
            None,
            1,
            1024,
            Arc::new(TerminalRolloutCounters::default()),
        );
        let initial = operation.observation().unwrap();
        assert_eq!(initial.legacy_state, TerminalCommandState::Submitted);
        assert_eq!(
            initial.execution_evidence,
            TerminalCommandExecutionEvidence::Unknown
        );
        assert!(!initial.source_may_be_enqueued);
        assert!(initial.no_auto_replay);
        assert_eq!(
            initial,
            operation.observation().unwrap(),
            "a read mutated state"
        );

        assert!(operation.request_settlement(requested).unwrap());
        let cancelling = operation.observation().unwrap();
        assert_eq!(
            cancelling.legacy_state,
            TerminalCommandState::CancelRequested
        );
        assert!(!operation.request_settlement(requested).unwrap());
        assert_eq!(cancelling, operation.observation().unwrap());
        operation.settle_unsubmitted().unwrap();
        let settled = operation.observation().unwrap();
        assert!(settled.legacy_state.is_terminal());
        assert_eq!(
            settled.execution_evidence,
            TerminalCommandExecutionEvidence::Unknown
        );
        assert!(!operation.request_settlement(requested).unwrap());
        operation.settle_unsubmitted().unwrap();
        assert_eq!(settled, operation.observation().unwrap());

        let json = serde_json::to_value(settled).unwrap();
        let mut keys = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "agentSessionId",
                "commandId",
                "displaySource",
                "draftCleared",
                "executionEvidence",
                "fullInputConfirmed",
                "leaseGeneration",
                "legacyRevision",
                "legacyState",
                "mayHaveSubmitted",
                "noAutoReplay",
                "operationId",
                "phase",
                "safeActions",
                "sourceMayBeEnqueued",
                "sourceRevision",
                "submissionIntentDurable",
                "taskId"
            ]
        );
        assert!(!json.to_string().contains("private-source"));
    }
}

#[test]
fn terminal_reconnect_verifies_backend_ancestry_and_rejects_unrelated_transports() {
    let broker = TerminalSessionBroker::enabled_for_test(512, 1_048_576, 1_048_576);
    let geometry = TerminalGeometry::new(80, 24);
    broker
        .attach_transport("original", None, TerminalTransportKind::LocalPty, geometry)
        .unwrap();
    broker
        .attach_transport("unrelated", None, TerminalTransportKind::LocalPty, geometry)
        .unwrap();
    broker
        .attach_transport(
            "replacement",
            Some("original"),
            TerminalTransportKind::LocalPty,
            geometry,
        )
        .unwrap();
    assert!(broker
        .is_replacement_transport("original", "replacement")
        .unwrap());
    assert!(!broker
        .is_replacement_transport("unrelated", "replacement")
        .unwrap());
    broker
        .attach_transport(
            "second",
            Some("replacement"),
            TerminalTransportKind::LocalPty,
            geometry,
        )
        .unwrap();
    assert!(broker
        .is_replacement_transport("original", "second")
        .unwrap());
    assert!(broker
        .is_replacement_transport("replacement", "second")
        .unwrap());
    assert!(broker
        .is_replacement_transport("original", "replacement")
        .is_err());
}

fn attach_ready_user_ssh_transport(
    broker: &TerminalSessionBroker,
    transport_session_id: &str,
) -> TerminalBrokerAttachment {
    let attachment = broker
        .attach_transport(
            transport_session_id,
            None,
            TerminalTransportKind::SshPty,
            TerminalGeometry::new(100, 30),
        )
        .unwrap()
        .unwrap();
    let integration_id = format!("integration-{transport_session_id}");
    broker
        .register_integration_channel(
            transport_session_id,
            &integration_id,
            TerminalShellKind::Bash,
        )
        .unwrap();
    for event in [
        TerminalIntegrationControlEvent::Ready {
            shell: TerminalShellKind::Bash,
        },
        TerminalIntegrationControlEvent::PromptStart {
            cwd: "/home/tester".into(),
        },
        TerminalIntegrationControlEvent::PromptEnd,
    ] {
        broker
            .accept_integration_event(transport_session_id, &integration_id, event)
            .unwrap();
    }
    attachment
}

#[cfg(unix)]
fn run_native_shell_broker_acceptance(shell: &str, args: &[&str], label: &str) {
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    use std::io::{Read, Write};
    use std::thread;
    use std::time::{Duration, Instant};

    let broker = TerminalSessionBroker::enabled_for_test(512, 1_048_576, 1_048_576);
    let attachment = broker
        .attach_transport(
            "shell-transport",
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap()
        .unwrap();
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    pair.master
        .resize(PtySize {
            rows: 33,
            cols: 111,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    broker
        .resize("shell-transport", TerminalGeometry::new(111, 33))
        .unwrap();
    let mut reader = pair.master.try_clone_reader().unwrap();
    let mut writer = pair.master.take_writer().unwrap();
    let mut command = CommandBuilder::new(shell);
    command.args(args);
    let history = tempfile::tempdir().unwrap();
    command.env("HISTFILE", history.path().join("history.txt"));
    command.env("TERM", "xterm-256color");
    command.env("LC_ALL", "C");
    command.env("PS1", "");
    let mut child = pair.slave.spawn_command(command).unwrap();
    drop(pair.slave);

    let reader_broker = broker.clone();
    let reader_shell = shell.to_string();
    let reader_thread = thread::spawn(move || -> Result<_, String> {
        let mut raw = Vec::new();
        let mut frames = Vec::new();
        let mut buffer = [0_u8; 257];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    let bytes = &buffer[..count];
                    let frame = reader_broker
                        .observe_raw_output("shell-transport", bytes)?
                        .ok_or_else(|| "enabled broker omitted a raw frame".to_string())?;
                    if frame.bytes != bytes {
                        return Err("broker display frame changed PTY bytes".into());
                    }
                    raw.extend_from_slice(bytes);
                    frames.push(frame);
                }
                // Unix PTY masters commonly report EIO after the slave
                // closes. It is EOF only after some output was observed.
                Err(error) if error.raw_os_error() == Some(libc::EIO) && !raw.is_empty() => {
                    break;
                }
                Err(error) => return Err(format!("read {reader_shell} PTY: {error}")),
            }
        }
        Ok((raw, frames))
    });

    let input = format!(
                        "printf 'SHELLSPAN_{label}_RAW_BEGIN:'; printf '\\377'; printf ':\\033[31mred\\033[0m:'; printf '\\346\\261\\211'; printf ':END'; exit\n"
                    );
    broker
        .admit_terminal_input(
            "shell-transport",
            TerminalBrokerInputSource::User,
            TerminalInputKind::Text,
            input.as_bytes(),
            || {
                writer
                    .write_all(input.as_bytes())
                    .map_err(|error| format!("write {shell} PTY: {error}"))?;
                writer
                    .flush()
                    .map_err(|error| format!("flush {shell} PTY: {error}"))
            },
        )
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(15);
    let status = loop {
        match child.try_wait().unwrap() {
            Some(status) => break status,
            None if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            None => {
                child.kill().unwrap();
                panic!("{shell} PTY did not exit before acceptance deadline");
            }
        }
    };
    drop(writer);
    drop(pair.master);
    let (raw, frames) = reader_thread.join().unwrap().unwrap();

    assert!(status.success(), "{shell} exited unsuccessfully");
    assert!(raw.windows(2).any(|window| window == [0x1b, b'[']));
    assert!(
        raw.contains(&0xff),
        "{shell} did not emit the non-UTF-8 byte"
    );
    assert!(raw
        .windows(format!("SHELLSPAN_{label}_RAW_BEGIN:").len())
        .any(|window| window == format!("SHELLSPAN_{label}_RAW_BEGIN:").as_bytes()));
    assert_eq!(
        frames
            .iter()
            .flat_map(|frame| frame.bytes.iter().copied())
            .collect::<Vec<_>>(),
        raw
    );
    let mut next_offset = 0_u64;
    for (index, frame) in frames.iter().enumerate() {
        assert_eq!(frame.sequence, index as u64 + 1);
        assert_eq!(frame.byte_offset, next_offset);
        next_offset += frame.bytes.len() as u64;
    }
    let replay = broker
        .replay_output(
            &attachment.terminal_session_id,
            attachment.terminal_generation,
            1,
            512,
            1_048_576,
        )
        .unwrap();
    assert_eq!(
        replay
            .frames
            .iter()
            .flat_map(|frame| frame.bytes.iter().copied())
            .collect::<Vec<_>>(),
        raw
    );
    let snapshot = broker
        .snapshot(Some("shell-transport"))
        .unwrap()
        .session
        .unwrap();
    assert_eq!(snapshot.geometry, TerminalGeometry::new(111, 33));
    assert_eq!(snapshot.next_byte_offset, raw.len() as u64);
    assert_eq!(snapshot.next_input_sequence, 2);
    assert_eq!(
        snapshot.subscribers.display.observed_bytes,
        raw.len() as u64
    );
    assert_eq!(
        snapshot.subscribers.capture.observed_bytes,
        raw.len() as u64
    );
    assert_eq!(
        snapshot.subscribers.integration.observed_bytes,
        raw.len() as u64
    );
    assert_eq!(snapshot.subscribers.screen.observed_bytes, raw.len() as u64);
}

#[cfg(target_os = "windows")]
fn run_windows_powershell_broker_acceptance(shell: &str, label: &str) {
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    use std::io::{ErrorKind, Read, Write};
    use std::thread;
    use std::time::{Duration, Instant};

    let broker = TerminalSessionBroker::enabled_for_test(512, 1_048_576, 1_048_576);
    let attachment = broker
        .attach_transport(
            "windows-shell-transport",
            None,
            TerminalTransportKind::WindowsConPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap()
        .unwrap();
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    pair.master
        .resize(PtySize {
            rows: 33,
            cols: 111,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    broker
        .resize("windows-shell-transport", TerminalGeometry::new(111, 33))
        .unwrap();
    let mut reader = pair.master.try_clone_reader().unwrap();
    let mut writer = pair.master.take_writer().unwrap();
    let mut command = CommandBuilder::new(shell);
    let history = crate::windows_shell_history::WindowsShellHistory::configure(&mut command);
    command.env("TERM", "xterm-256color");
    let mut child = pair.slave.spawn_command(command).unwrap();
    drop(pair.slave);

    let reader_broker = broker.clone();
    let reader_shell = shell.to_string();
    let reader_thread = thread::spawn(move || -> Result<_, String> {
        let mut raw = Vec::new();
        let mut frames = Vec::new();
        let mut buffer = [0_u8; 31];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    let bytes = &buffer[..count];
                    let frame = reader_broker
                        .observe_raw_output("windows-shell-transport", bytes)?
                        .ok_or_else(|| "enabled broker omitted a ConPTY frame".to_string())?;
                    if frame.bytes != bytes {
                        return Err("broker display frame changed ConPTY bytes".into());
                    }
                    raw.extend_from_slice(bytes);
                    frames.push(frame);
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        ErrorKind::BrokenPipe | ErrorKind::UnexpectedEof
                    ) && !raw.is_empty() =>
                {
                    break;
                }
                Err(error) => return Err(format!("read {reader_shell} ConPTY: {error}")),
            }
        }
        Ok((raw, frames))
    });

    // Keep the actual output marker, ESC byte, Unicode scalar, geometry,
    // and long payload out of the echoed input. The second admission also
    // depends on variables created by the first, so reversing or dropping
    // either independently admitted write cannot satisfy the assertion.
    let output_marker = format!("SHELLSPAN_{label}_OUTPUT_BEGIN:");
    let first_input = format!("$m=('SHELL'+'SPAN_{label}_OUTPUT_BEGIN:'); $e=[char]27\r");
    assert!(!first_input
        .as_bytes()
        .windows(output_marker.len())
        .any(|window| window == output_marker.as_bytes()));
    let first_receipt = broker
        .admit_terminal_input(
            "windows-shell-transport",
            TerminalBrokerInputSource::User,
            TerminalInputKind::Text,
            first_input.as_bytes(),
            || {
                writer
                    .write_all(first_input.as_bytes())
                    .map_err(|error| format!("write {shell} ConPTY: {error}"))?;
                writer
                    .flush()
                    .map_err(|error| format!("flush {shell} ConPTY: {error}"))
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(first_receipt.input_sequence, 1);
    assert_eq!(first_receipt.accepted_bytes, first_input.len());
    assert_eq!(first_receipt.source_owner_id, USER_OWNER_ID);

    let second_input = "if (($Host.UI.RawUI.WindowSize.Width -ne 111) -or ($Host.UI.RawUI.WindowSize.Height -ne 33)) { exit 91 }; [Console]::Write(($m+$e+'[31mred'+$e+'[0m:'+([char]0x6c49)+':111x33:'+('Q'*8)+':OUTPUT_END')); exit 0\r";
    assert!(!second_input
        .as_bytes()
        .windows(output_marker.len())
        .any(|window| window == output_marker.as_bytes()));
    assert!(!second_input.as_bytes().contains(&0x1b));
    assert!(!second_input
        .as_bytes()
        .windows("汉".len())
        .any(|window| window == "汉".as_bytes()));
    let second_receipt = broker
        .admit_terminal_input(
            "windows-shell-transport",
            TerminalBrokerInputSource::User,
            TerminalInputKind::Text,
            second_input.as_bytes(),
            || {
                writer
                    .write_all(second_input.as_bytes())
                    .map_err(|error| format!("write {shell} ConPTY: {error}"))?;
                writer
                    .flush()
                    .map_err(|error| format!("flush {shell} ConPTY: {error}"))
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(second_receipt.input_sequence, 2);
    assert_eq!(second_receipt.accepted_bytes, second_input.len());
    assert_eq!(second_receipt.source_owner_id, USER_OWNER_ID);

    let deadline = Instant::now() + Duration::from_secs(20);
    let status = loop {
        match child.try_wait().unwrap() {
            Some(status) => break status,
            None if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            None => {
                child.kill().unwrap();
                panic!("{shell} ConPTY did not exit before acceptance deadline");
            }
        }
    };
    drop(writer);
    drop(pair.master);
    let (raw, frames) = reader_thread.join().unwrap().unwrap();

    assert!(status.success(), "{shell} exited unsuccessfully");
    history.verify(label, true);
    let expected_shell_output = |reset: &[u8]| {
        let mut expected = output_marker.as_bytes().to_vec();
        expected.extend_from_slice(b"\x1b[31mred\x1b[");
        expected.extend_from_slice(reset);
        expected.extend_from_slice(b"m:");
        expected.extend_from_slice("汉".as_bytes());
        expected.extend_from_slice(b":111x33:");
        expected.extend(std::iter::repeat_n(b'Q', 8));
        expected.extend_from_slice(b":OUTPUT_END");
        expected
    };
    // ConPTY may canonicalize SGR reset `0m` to its equivalent `m`.
    // Either spelling is transport output; the Broker must preserve the
    // exact spelling it actually received, which the frame assertion below proves.
    let expected_variants = [expected_shell_output(b"0"), expected_shell_output(b"")];
    assert!(
        expected_variants.iter().any(|expected| raw
            .windows(expected.len())
            .any(|window| window == expected.as_slice())),
        "{shell} output did not contain the echo-independent payload; raw={:?}",
        String::from_utf8_lossy(&raw)
    );
    assert!(
        frames.len() > 1,
        "ConPTY output must span multiple raw frames"
    );
    assert_eq!(
        frames
            .iter()
            .flat_map(|frame| frame.bytes.iter().copied())
            .collect::<Vec<_>>(),
        raw
    );
    let mut next_offset = 0_u64;
    for (index, frame) in frames.iter().enumerate() {
        assert_eq!(frame.sequence, index as u64 + 1);
        assert_eq!(frame.byte_offset, next_offset);
        next_offset += frame.bytes.len() as u64;
    }
    let bounded_replay = broker
        .replay_output(
            &attachment.terminal_session_id,
            attachment.terminal_generation,
            1,
            1,
            1_048_576,
        )
        .unwrap();
    assert_eq!(bounded_replay.frames, vec![frames[0].clone()]);
    assert_eq!(bounded_replay.through_sequence, 1);
    assert!(bounded_replay.has_more);
    let replay = broker
        .replay_output(
            &attachment.terminal_session_id,
            attachment.terminal_generation,
            1,
            512,
            1_048_576,
        )
        .unwrap();
    assert_eq!(
        replay
            .frames
            .iter()
            .flat_map(|frame| frame.bytes.iter().copied())
            .collect::<Vec<_>>(),
        raw
    );
    let snapshot = broker
        .snapshot(Some("windows-shell-transport"))
        .unwrap()
        .session
        .unwrap();
    assert_eq!(snapshot.geometry, TerminalGeometry::new(111, 33));
    assert_eq!(snapshot.next_byte_offset, raw.len() as u64);
    assert_eq!(snapshot.next_input_sequence, 3);
    assert_eq!(
        snapshot.subscribers.display.observed_bytes,
        raw.len() as u64
    );
    assert_eq!(
        snapshot.subscribers.capture.observed_bytes,
        raw.len() as u64
    );
    assert_eq!(
        snapshot.subscribers.integration.observed_bytes,
        raw.len() as u64
    );
    assert_eq!(snapshot.subscribers.screen.observed_bytes, raw.len() as u64);
}

#[cfg(target_os = "macos")]
#[test]
fn macos_bash_pty_broker_preserves_raw_bytes_input_order_and_resize() {
    run_native_shell_broker_acceptance("/bin/bash", &["--noprofile", "--norc"], "MACOS_BASH");
}

#[cfg(target_os = "macos")]
#[test]
fn macos_zsh_pty_broker_preserves_raw_bytes_input_order_and_resize() {
    run_native_shell_broker_acceptance("/bin/zsh", &["-f"], "MACOS_ZSH");
}

#[cfg(target_os = "linux")]
#[test]
fn linux_bash_pty_broker_preserves_raw_bytes_input_order_and_resize() {
    run_native_shell_broker_acceptance("/bin/bash", &["--noprofile", "--norc"], "LINUX_BASH");
}

#[cfg(target_os = "linux")]
#[test]
fn linux_zsh_pty_broker_preserves_raw_bytes_input_order_and_resize() {
    run_native_shell_broker_acceptance("/bin/zsh", &["-f"], "LINUX_ZSH");
}

#[cfg(target_os = "windows")]
#[test]
#[ignore = "run explicitly in the native Windows PowerShell 5.1 acceptance lane"]
fn windows_powershell_5_1_conpty_broker_preserves_raw_bytes_order_and_resize() {
    run_windows_powershell_broker_acceptance("powershell.exe", "WINDOWS_POWERSHELL_5_1");
}

#[cfg(target_os = "windows")]
#[test]
#[ignore = "run explicitly in the native PowerShell 7 acceptance lane"]
fn windows_powershell_7_conpty_broker_preserves_raw_bytes_order_and_resize() {
    run_windows_powershell_broker_acceptance("pwsh.exe", "POWERSHELL_7");
}

fn attached(broker: &TerminalSessionBroker, transport: &str) -> TerminalBrokerAttachment {
    broker
        .attach_transport(
            transport,
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap()
        .unwrap()
}

fn frame(
    attachment: &TerminalBrokerAttachment,
    sequence: u64,
    byte_offset: u64,
    bytes: &[u8],
) -> TerminalRawOutputFrame {
    TerminalRawOutputFrame {
        protocol_version: 1,
        terminal_session_id: attachment.terminal_session_id.clone(),
        terminal_generation: attachment.terminal_generation,
        frame_type: "rawOutput",
        sequence,
        byte_offset,
        bytes: bytes.to_vec(),
    }
}

#[test]
fn rollout_defaults_are_native_desktop_scoped_non_persisted_and_rollback_closes_generations() {
    let broker = TerminalSessionBroker::default();
    let snapshot = broker.snapshot(None).unwrap();
    assert_eq!(snapshot.rollout.name, TERMINAL_BROKER_FLAG_NAME);
    assert_eq!(
        snapshot.rollout.enabled,
        cfg!(any(target_os = "macos", target_os = "windows"))
    );
    assert_eq!(
        snapshot.rollout.default_enabled,
        cfg!(any(target_os = "macos", target_os = "windows"))
    );
    assert!(!snapshot.rollout.persisted);
    assert_eq!(snapshot.rollout.mode, "cooperative");
    assert_eq!(
        snapshot.shell_integration_rollout.enabled,
        cfg!(any(target_os = "macos", target_os = "windows"))
    );
    assert_eq!(
        snapshot.terminal_execute_rollout.enabled,
        cfg!(any(target_os = "macos", target_os = "windows"))
    );
    assert_eq!(
        snapshot.remote_bound_terminal_rollout.name,
        TERMINAL_REMOTE_BOUND_TERMINAL_FLAG_NAME
    );
    assert_eq!(
        snapshot.remote_bound_terminal_rollout.enabled,
        cfg!(any(target_os = "macos", target_os = "windows"))
    );
    assert_eq!(
        snapshot.remote_bound_terminal_rollout.default_enabled,
        cfg!(any(target_os = "macos", target_os = "windows"))
    );
    assert_eq!(
        snapshot.interactive_tools_rollout.name,
        TERMINAL_INTERACTIVE_TOOLS_FLAG_NAME
    );
    assert_eq!(
        snapshot.interactive_tools_rollout.enabled,
        cfg!(any(target_os = "macos", target_os = "windows"))
    );
    assert_eq!(
        snapshot.interactive_tools_rollout.default_enabled,
        cfg!(any(target_os = "macos", target_os = "windows"))
    );
    assert_eq!(
        snapshot.remote_interactive_tools_rollout.name,
        TERMINAL_REMOTE_INTERACTIVE_TOOLS_FLAG_NAME
    );
    assert!(!snapshot.remote_interactive_tools_rollout.enabled);
    assert!(!snapshot.remote_interactive_tools_rollout.default_enabled);
    assert!(!snapshot.shell_integration_rollout.persisted);
    assert!(!snapshot.terminal_execute_rollout.persisted);
    assert!(!snapshot.remote_bound_terminal_rollout.persisted);
    assert!(!snapshot.interactive_tools_rollout.persisted);
    assert!(!snapshot.remote_interactive_tools_rollout.persisted);
    assert_eq!(
        broker
            .attach_transport(
                "transport-1",
                None,
                if cfg!(target_os = "windows") {
                    TerminalTransportKind::WindowsConPty
                } else {
                    TerminalTransportKind::LocalPty
                },
                TerminalGeometry::new(80, 24),
            )
            .unwrap()
            .is_some(),
        cfg!(any(target_os = "macos", target_os = "windows"))
    );

    let rollback = TerminalSessionBroker::enabled_for_test(8, 1_024, 32);
    attached(&rollback, "rollback-transport");
    rollback
        .apply_trusted_rollout(
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
        )
        .unwrap();
    let snapshot = rollback.snapshot(Some("rollback-transport")).unwrap();
    assert!(!snapshot.rollout.enabled);
    assert_eq!(
        snapshot.session.unwrap().close_reason,
        Some(TerminalGenerationCloseReason::BrokerShutdown)
    );
    assert!(rollback
        .observe_raw_output("rollback-transport", b"display remains available")
        .unwrap()
        .is_none());
}

#[cfg(target_os = "windows")]
#[test]
fn phase6_windows_rollbacks_make_visible_commands_unavailable() {
    let broker = TerminalSessionBroker::default();
    broker
        .attach_transport(
            "windows-local",
            None,
            TerminalTransportKind::WindowsConPty,
            TerminalGeometry::new(100, 30),
        )
        .unwrap()
        .unwrap();
    broker
        .register_integration_channel(
            "windows-local",
            "windows-integration",
            TerminalShellKind::PowerShell7,
        )
        .unwrap();
    for event in [
        TerminalIntegrationControlEvent::Ready {
            shell: TerminalShellKind::PowerShell7,
        },
        TerminalIntegrationControlEvent::PromptStart {
            cwd: "C:\\workspace".into(),
        },
        TerminalIntegrationControlEvent::PromptEnd,
    ] {
        broker
            .accept_integration_event("windows-local", "windows-integration", event)
            .unwrap();
    }
    assert_eq!(
        broker.visible_command_route("windows-local").unwrap(),
        TerminalVisibleCommandRoute::TerminalExecute
    );

    broker
        .apply_trusted_rollout(
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
        )
        .unwrap();
    assert_eq!(
        broker.visible_command_route("windows-local").unwrap(),
        TerminalVisibleCommandRoute::Unavailable,
        "Windows local rollback must make visible commands unavailable"
    );
}

#[cfg(target_os = "macos")]
#[test]
fn phase6_macos_rollbacks_make_visible_commands_unavailable() {
    let broker = TerminalSessionBroker::default();
    broker
        .attach_transport(
            "macos-local",
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(100, 30),
        )
        .unwrap()
        .unwrap();
    broker
        .register_integration_channel("macos-local", "macos-integration", TerminalShellKind::Zsh)
        .unwrap();
    for event in [
        TerminalIntegrationControlEvent::Ready {
            shell: TerminalShellKind::Zsh,
        },
        TerminalIntegrationControlEvent::PromptStart {
            cwd: "/tmp/workspace".into(),
        },
        TerminalIntegrationControlEvent::PromptEnd,
    ] {
        broker
            .accept_integration_event("macos-local", "macos-integration", event)
            .unwrap();
    }
    assert_eq!(
        broker.visible_command_route("macos-local").unwrap(),
        TerminalVisibleCommandRoute::TerminalExecute
    );

    broker
        .apply_trusted_rollout(
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
        )
        .unwrap();
    assert_eq!(
        broker.visible_command_route("macos-local").unwrap(),
        TerminalVisibleCommandRoute::Unavailable,
        "macOS local rollback must make visible commands unavailable"
    );
}

#[test]
fn rollout_counters_are_bounded_privacy_safe_and_cover_phase6_signals() {
    let broker = TerminalSessionBroker::phase5_enabled_for_test(4);
    let attachment = broker
        .attach_transport(
            "counter-transport",
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(20, 4),
        )
        .unwrap()
        .unwrap();
    broker
        .register_integration_channel(
            "counter-transport",
            "counter-integration",
            TerminalShellKind::Zsh,
        )
        .unwrap();
    for event in [
        TerminalIntegrationControlEvent::Ready {
            shell: TerminalShellKind::Zsh,
        },
        TerminalIntegrationControlEvent::PromptStart { cwd: "/tmp".into() },
        TerminalIntegrationControlEvent::PromptEnd,
    ] {
        broker
            .accept_integration_event("counter-transport", "counter-integration", event)
            .unwrap();
    }

    let secret = "phase6-secret-must-not-be-counted";
    broker
        .observe_raw_output("counter-transport", secret.as_bytes())
        .unwrap();
    for _ in 0..TRANSPORT_LATENCY_SAMPLE_INTERVAL_FRAMES {
        broker
            .observe_raw_output("counter-transport", b"x")
            .unwrap();
    }
    broker.set_output_paused("counter-transport", true).unwrap();
    broker.set_output_paused("counter-transport", true).unwrap();
    assert_eq!(
        broker
            .wait_terminal(
                "counter-transport",
                TerminalWaitRequest {
                    after_screen_version: None,
                    after_output_sequence: None,
                    after_lifecycle_sequence: None,
                    text: None,
                    case_sensitive: false,
                    idle: None,
                    timeout: Duration::ZERO,
                },
            )
            .unwrap()
            .reason,
        TerminalWaitReason::TimedOut
    );

    let timed_out = TerminalCommandOperation::new(
        attachment.terminal_session_id.clone(),
        attachment.terminal_generation,
        "counter-timeout".into(),
        "safe".into(),
        None,
        1,
        4,
        Arc::clone(&broker.counters),
    );
    assert!(timed_out
        .request_settlement(TerminalCommandRequestedSettlement::TimedOut)
        .unwrap());
    let taken_over = TerminalCommandOperation::new(
        attachment.terminal_session_id.clone(),
        attachment.terminal_generation,
        "counter-takeover".into(),
        "safe".into(),
        None,
        1,
        4,
        Arc::clone(&broker.counters),
    );
    assert!(taken_over
        .request_settlement(TerminalCommandRequestedSettlement::TakenOver)
        .unwrap());
    let uncertain = TerminalCommandOperation::new(
        attachment.terminal_session_id,
        attachment.terminal_generation,
        "counter-uncertain".into(),
        "safe".into(),
        None,
        1,
        4,
        Arc::clone(&broker.counters),
    );
    assert!(uncertain.mark_uncertain().unwrap());

    broker
        .apply_trusted_rollout(
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
        )
        .unwrap();
    assert!(
        !broker
            .snapshot(None)
            .unwrap()
            .remote_bound_terminal_rollout
            .enabled
    );

    let snapshot = broker.snapshot(Some("counter-transport")).unwrap();
    assert_eq!(snapshot.counters.integration_ready, 1);
    assert_eq!(snapshot.counters.lifecycle_matched, 3);
    assert_eq!(snapshot.counters.uncertainty, 1);
    assert_eq!(snapshot.counters.timeout, 2);
    assert_eq!(snapshot.counters.takeover, 1);
    assert_eq!(snapshot.counters.truncation, 1);
    assert_eq!(snapshot.counters.backpressure, 1);
    assert_eq!(snapshot.counters.transport_latency_samples, 2);
    assert!(
        snapshot.counters.transport_latency_total_micros
            >= snapshot.counters.transport_latency_max_micros
    );
    let serialized = serde_json::to_string(&snapshot.counters).unwrap();
    assert!(!serialized.contains(secret));
    assert!(!serialized.contains("commandLine"));
    assert!(!serialized.contains("integrationId\":\"counter-integration"));
    let values = serde_json::from_str::<serde_json::Value>(&serialized).unwrap();
    assert!(values
        .as_object()
        .unwrap()
        .values()
        .all(serde_json::Value::is_u64));
}

#[test]
fn failed_attachment_is_atomic_and_leaves_the_existing_generation_usable() {
    let broker = TerminalSessionBroker::enabled_for_test(8, 1024, 32);
    let original = attached(&broker, "transport-1");
    let before = broker.snapshot(Some("transport-1")).unwrap().session;

    assert_eq!(
        broker
            .attach_transport(
                "transport-candidate",
                Some("unknown-predecessor"),
                TerminalTransportKind::LocalPty,
                TerminalGeometry::new(100, 30),
            )
            .unwrap_err(),
        "TERMINAL_BROKER_PREDECESSOR_NOT_FOUND"
    );

    assert_eq!(
        broker.snapshot(Some("transport-1")).unwrap().session,
        before
    );
    assert!(broker
        .snapshot(Some("transport-candidate"))
        .unwrap()
        .session
        .is_none());
    let output = broker
        .observe_raw_output("transport-1", b"still-usable")
        .unwrap()
        .unwrap();
    assert_eq!(output.terminal_session_id, original.terminal_session_id);
    assert_eq!(output.terminal_generation, 1);
}

#[test]
fn closed_metadata_and_reconnect_transport_history_are_bounded() {
    let broker = TerminalSessionBroker::enabled_with_closed_capacity_for_test(2);
    for index in 1..=3 {
        let transport = format!("transport-{index}");
        attached(&broker, &transport);
        broker
            .close_transport(&transport, TerminalGenerationCloseReason::UserClosed)
            .unwrap();
    }

    assert_eq!(broker.metadata_counts(), (2, 2, 2));
    assert!(broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .is_none());
    let predecessor = broker
        .snapshot(Some("transport-2"))
        .unwrap()
        .session
        .unwrap();
    let replacement = broker
        .attach_transport(
            "transport-4",
            Some("transport-2"),
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        replacement.terminal_session_id,
        predecessor.terminal_session_id
    );
    assert_eq!(replacement.terminal_generation, 2);
    assert!(broker
        .snapshot(Some("transport-2"))
        .unwrap()
        .session
        .is_none());
    assert_eq!(broker.metadata_counts(), (2, 2, 1));

    // Repeated rollover for one logical session keeps only its current
    // transport mapping rather than one tombstone per generation.
    broker
        .attach_transport(
            "transport-5",
            Some("transport-4"),
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap();
    assert_eq!(broker.metadata_counts(), (2, 2, 1));
}

#[test]
fn raw_bytes_have_exact_sequence_offsets_and_independent_subscribers() {
    let broker = TerminalSessionBroker::enabled_for_test(8, 1024, 3);
    let attachment = attached(&broker, "transport-1");
    let first = broker
        .observe_raw_output("transport-1", &[0xff, 0x00])
        .unwrap()
        .unwrap();
    let second = broker
        .observe_raw_output("transport-1", b"a\r\n")
        .unwrap()
        .unwrap();
    assert_eq!((first.sequence, first.byte_offset), (1, 0));
    assert_eq!((second.sequence, second.byte_offset), (2, 2));
    assert_eq!(
        [first.bytes, second.bytes].concat(),
        [0xff, 0x00, b'a', b'\r', b'\n']
    );
    assert_eq!(
        broker.captured_bytes(&attachment.terminal_session_id),
        [0xff, 0x00, b'a']
    );

    let snapshot = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap();
    assert!(snapshot.capture_truncated);
    assert_eq!(
        snapshot.subscribers.capture.status,
        TerminalSubscriberStatus::Truncated
    );
    assert_eq!(snapshot.subscribers.display.through_output_sequence, 2);
    assert_eq!(snapshot.subscribers.integration.through_output_sequence, 2);
    assert_eq!(snapshot.subscribers.screen.through_output_sequence, 2);
    assert_eq!(snapshot.subscribers.display.observed_bytes, 5);
    assert_eq!(snapshot.next_byte_offset, 5);
}

#[test]
fn replay_is_bounded_and_duplicate_and_gap_rules_are_exact() {
    let broker = TerminalSessionBroker::enabled_for_test(2, 4, 32);
    let attachment = attached(&broker, "transport-1");
    broker.observe_raw_output("transport-1", b"aa").unwrap();
    broker.observe_raw_output("transport-1", b"bb").unwrap();
    broker.observe_raw_output("transport-1", b"cc").unwrap();

    assert!(broker
        .replay_output(&attachment.terminal_session_id, 1, 1, 8, 64)
        .unwrap_err()
        .starts_with("TERMINAL_BROKER_REPLAY_UNAVAILABLE:"));
    let replay = broker
        .replay_output(&attachment.terminal_session_id, 1, 2, 8, 64)
        .unwrap();
    assert_eq!(
        replay
            .frames
            .iter()
            .map(|frame| frame.sequence)
            .collect::<Vec<_>>(),
        vec![2, 3]
    );
    assert!(!replay.has_more);

    assert_eq!(
        broker
            .ingest_test_frame(frame(&attachment, 3, 4, b"cc"))
            .unwrap(),
        RawFrameAcceptance::Duplicate
    );
    assert!(broker
        .ingest_test_frame(frame(&attachment, 3, 4, b"XX"))
        .unwrap_err()
        .starts_with("TERMINAL_BROKER_CONFLICTING_DUPLICATE"));
    assert!(broker
        .ingest_test_frame(frame(&attachment, 5, 6, b"gap"))
        .unwrap_err()
        .starts_with("TERMINAL_BROKER_OUTPUT_GAP:"));
    let gap_snapshot = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap();
    assert_eq!(
        gap_snapshot.subscribers.display.status,
        TerminalSubscriberStatus::Gap
    );
    assert_eq!(gap_snapshot.subscribers.display.through_output_sequence, 3);
    assert_eq!(
        broker
            .ingest_test_frame(frame(&attachment, 4, 6, b"ok"))
            .unwrap(),
        RawFrameAcceptance::Accepted
    );
    let repaired = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap();
    assert_eq!(
        repaired.subscribers.display.status,
        TerminalSubscriberStatus::Active
    );
}

#[test]
fn reconnect_preserves_session_identity_resets_counters_and_rejects_stale_data() {
    let broker = TerminalSessionBroker::enabled_for_test(8, 1024, 32);
    let first = attached(&broker, "transport-1");
    broker.observe_raw_output("transport-1", b"old").unwrap();
    let old_lease = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap()
        .lease
        .unwrap();

    let second = broker
        .attach_transport(
            "transport-2",
            Some("transport-1"),
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(100, 30),
        )
        .unwrap()
        .unwrap();
    assert_eq!(second.terminal_session_id, first.terminal_session_id);
    assert_eq!(second.terminal_generation, first.terminal_generation + 1);
    assert!(broker.observe_raw_output("transport-1", b"stale").is_err());
    let new_frame = broker
        .observe_raw_output("transport-2", b"new")
        .unwrap()
        .unwrap();
    assert_eq!((new_frame.sequence, new_frame.byte_offset), (1, 0));
    broker.mark_output_ready("transport-2").unwrap();
    broker.set_output_paused("transport-2", true).unwrap();
    broker
        .resize("transport-2", TerminalGeometry::new(132, 43))
        .unwrap();
    let current = broker
        .snapshot(Some("transport-2"))
        .unwrap()
        .session
        .unwrap();
    assert!(current.output_listener_ready);
    assert!(current.output_paused);
    assert_eq!(current.geometry, TerminalGeometry::new(132, 43));

    let stale_input = TerminalInputRequest {
        terminal_session_id: first.terminal_session_id,
        terminal_generation: first.terminal_generation,
        lease_id: old_lease.lease_id,
        input_sequence: 1,
        source: TerminalBrokerInputSource::User,
        input_kind: TerminalInputKind::Text,
        bytes: b"stale".to_vec(),
    };
    assert!(broker
        .validate_test_input(&stale_input)
        .unwrap_err()
        .starts_with("TERMINAL_BROKER_STALE_GENERATION"));
}

#[test]
fn lease_identity_and_one_input_path_cover_user_agent_and_scoped_system_control() {
    let broker = TerminalSessionBroker::enabled_for_test(8, 1024, 32);
    let attachment = attached(&broker, "transport-1");
    let written = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
    let sink = Arc::clone(&written);
    broker
        .admit_terminal_input(
            "transport-1",
            TerminalBrokerInputSource::User,
            TerminalInputKind::Text,
            b"user",
            move || {
                sink.lock().unwrap().push(b"user".to_vec());
                Ok(())
            },
        )
        .unwrap();
    let user_lease = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap()
        .lease
        .unwrap();
    let stale_sequence = TerminalInputRequest {
        terminal_session_id: attachment.terminal_session_id.clone(),
        terminal_generation: attachment.terminal_generation,
        lease_id: user_lease.lease_id.clone(),
        input_sequence: 1,
        source: TerminalBrokerInputSource::User,
        input_kind: TerminalInputKind::Text,
        bytes: b"duplicate".to_vec(),
    };
    assert!(broker
        .validate_test_input(&stale_sequence)
        .unwrap_err()
        .starts_with("TERMINAL_BROKER_STALE_INPUT:"));
    let agent_lease = broker
        .acquire_agent_lease("transport-1", "agent-1", "task-1", "operation-1")
        .unwrap()
        .unwrap();
    assert!(broker
        .admit_terminal_input(
            "transport-1",
            TerminalBrokerInputSource::User,
            TerminalInputKind::Text,
            b"blocked",
            || panic!("rejected input must not reach the transport"),
        )
        .unwrap_err()
        .starts_with("TERMINAL_BROKER_LEASE_IDENTITY_MISMATCH"));
    broker
        .admit_terminal_input(
            "transport-1",
            TerminalBrokerInputSource::Agent {
                agent_session_id: "agent-1".into(),
                task_id: "task-1".into(),
                operation_id: "operation-1".into(),
            },
            TerminalInputKind::Text,
            b"agent",
            || Ok(()),
        )
        .unwrap();
    broker
        .admit_terminal_input(
            "transport-1",
            TerminalBrokerInputSource::System {
                operation_id: "operation-1".into(),
            },
            TerminalInputKind::Interrupt,
            &[3],
            || Ok(()),
        )
        .unwrap();
    assert!(broker
        .admit_terminal_input(
            "transport-1",
            TerminalBrokerInputSource::System {
                operation_id: "operation-wrong".into(),
            },
            TerminalInputKind::Interrupt,
            &[3],
            || panic!("unscoped control must not reach the transport"),
        )
        .unwrap_err()
        .starts_with("TERMINAL_BROKER_SYSTEM_CONTROL_NOT_SCOPED"));
    assert_eq!(written.lock().unwrap().as_slice(), [b"user"]);
    assert_eq!(
        broker
            .snapshot(Some("transport-1"))
            .unwrap()
            .session
            .unwrap()
            .lease
            .unwrap()
            .lease_id,
        agent_lease.lease_id
    );
    assert!(broker
        .release_agent_lease("transport-1", "agent-1", "task-1", "operation-1")
        .unwrap());
    let user_lease = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap()
        .lease
        .unwrap();
    assert_ne!(user_lease.lease_id, agent_lease.lease_id);
    assert!(matches!(user_lease.owner, TerminalLeaseOwner::User { .. }));
    assert_eq!(attachment.terminal_generation, 1);
}

#[test]
fn diagnostic_snapshot_contains_counts_but_not_raw_or_captured_content() {
    let broker = TerminalSessionBroker::enabled_for_test(8, 1024, 32);
    attached(&broker, "transport-1");
    broker
        .observe_raw_output("transport-1", b"credential-like-secret")
        .unwrap();

    let json = serde_json::to_string(&broker.snapshot(Some("transport-1")).unwrap()).unwrap();
    assert!(!json.contains("credential-like-secret"));
    assert!(!json.contains("bytes"));
    assert!(json.contains("ownerId"));
    assert!(!json.contains("owner_id"));
    assert!(json.contains("captureByteCount"));
    assert!(json.contains("terminal_broker"));
    assert!(json.contains("remoteBoundTerminalRollout"));
    assert!(json.contains("terminal_remote_bound_terminal"));
}

#[test]
fn failed_transport_admission_consumes_no_input_sequence() {
    let broker = TerminalSessionBroker::enabled_for_test(8, 1024, 32);
    attached(&broker, "transport-1");
    assert_eq!(
        broker
            .admit_terminal_input(
                "transport-1",
                TerminalBrokerInputSource::User,
                TerminalInputKind::Text,
                b"not-written",
                || Err("transport unavailable".into()),
            )
            .unwrap_err(),
        "transport unavailable"
    );
    assert_eq!(
        broker
            .snapshot(Some("transport-1"))
            .unwrap()
            .session
            .unwrap()
            .next_input_sequence,
        1
    );
}

fn ready_phase3_broker() -> TerminalSessionBroker {
    let broker = TerminalSessionBroker::phase3_enabled_for_test(32);
    attached(&broker, "transport-1");
    broker
        .register_integration_channel("transport-1", "integration-1", TerminalShellKind::Zsh)
        .unwrap();
    broker
        .accept_integration_event(
            "transport-1",
            "integration-1",
            TerminalIntegrationControlEvent::Ready {
                shell: TerminalShellKind::Zsh,
            },
        )
        .unwrap();
    broker
        .accept_integration_event(
            "transport-1",
            "integration-1",
            TerminalIntegrationControlEvent::PromptStart { cwd: "/tmp".into() },
        )
        .unwrap();
    broker
        .accept_integration_event(
            "transport-1",
            "integration-1",
            TerminalIntegrationControlEvent::PromptEnd,
        )
        .unwrap();
    broker
}

#[test]
fn integration_state_revision_orders_lifecycle_failure_and_re_registration() {
    let broker = TerminalSessionBroker::phase3_enabled_for_test(32);
    attached(&broker, "transport-revision");
    let initial = broker
        .snapshot(Some("transport-revision"))
        .unwrap()
        .session
        .unwrap();
    assert_eq!(initial.integration_state_revision, 0);

    broker
        .register_integration_channel(
            "transport-revision",
            "integration-1",
            TerminalShellKind::Zsh,
        )
        .unwrap();
    for event in [
        TerminalIntegrationControlEvent::Ready {
            shell: TerminalShellKind::Zsh,
        },
        TerminalIntegrationControlEvent::PromptStart { cwd: "/tmp".into() },
        TerminalIntegrationControlEvent::PromptEnd,
    ] {
        broker
            .accept_integration_event("transport-revision", "integration-1", event)
            .unwrap();
    }
    let first_ready = broker
        .snapshot(Some("transport-revision"))
        .unwrap()
        .session
        .unwrap();
    assert_eq!(first_ready.integration_event_sequence, 3);
    assert_eq!(first_ready.integration_state_revision, 4);
    assert!(first_ready.prompt_ready);

    broker
        .integration_channel_closed(
            "transport-revision",
            "integration-1",
            "controlChannelClosed",
        )
        .unwrap();
    let degraded = broker
        .snapshot(Some("transport-revision"))
        .unwrap()
        .session
        .unwrap();
    assert_eq!(degraded.integration_event_sequence, 3);
    assert_eq!(degraded.integration_state_revision, 5);
    assert_eq!(
        degraded.integration_state,
        TerminalIntegrationState::Degraded
    );
    assert!(!degraded.prompt_ready);

    broker
        .register_integration_channel(
            "transport-revision",
            "integration-2",
            TerminalShellKind::Zsh,
        )
        .unwrap();
    for event in [
        TerminalIntegrationControlEvent::Ready {
            shell: TerminalShellKind::Zsh,
        },
        TerminalIntegrationControlEvent::PromptStart { cwd: "/tmp".into() },
        TerminalIntegrationControlEvent::PromptEnd,
    ] {
        broker
            .accept_integration_event("transport-revision", "integration-2", event)
            .unwrap();
    }
    let second_ready = broker
        .snapshot(Some("transport-revision"))
        .unwrap()
        .session
        .unwrap();
    assert_eq!(second_ready.integration_event_sequence, 3);
    assert_eq!(second_ready.integration_state_revision, 9);
    assert!(second_ready.prompt_ready);

    broker
        .acquire_agent_lease(
            "transport-revision",
            "agent-revision",
            "task-revision",
            "operation-revision",
        )
        .unwrap();
    let _operation = broker
        .begin_command(
            "transport-revision",
            "operation-revision",
            "printf revision",
        )
        .unwrap();
    let command_submitted = broker
        .snapshot(Some("transport-revision"))
        .unwrap()
        .session
        .unwrap();
    assert_eq!(command_submitted.integration_state_revision, 10);
    assert!(!command_submitted.prompt_ready);
}

#[test]
fn production_config_accepts_cooperative_integration_only_after_all_flags_enable() {
    let broker = TerminalSessionBroker::default();
    assert_eq!(
        broker.visible_command_route("transport-posix").unwrap(),
        TerminalVisibleCommandRoute::Unavailable
    );
    broker
        .apply_trusted_phase3_rollout(
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
        )
        .unwrap();
    for (transport, integration, kind, shell) in [
        (
            "transport-posix",
            "integration-posix",
            TerminalTransportKind::LocalPty,
            TerminalShellKind::Zsh,
        ),
        (
            "transport-powershell",
            "integration-powershell",
            TerminalTransportKind::WindowsConPty,
            TerminalShellKind::PowerShell7,
        ),
    ] {
        broker
            .attach_transport(transport, None, kind, TerminalGeometry::new(80, 24))
            .unwrap();
        broker
            .register_integration_channel(transport, integration, shell)
            .unwrap();

        broker
            .accept_integration_event(
                transport,
                integration,
                TerminalIntegrationControlEvent::Ready { shell },
            )
            .unwrap();
        broker
            .accept_integration_event(
                transport,
                integration,
                TerminalIntegrationControlEvent::PromptStart {
                    cwd: "/workspace".into(),
                },
            )
            .unwrap();
        broker
            .accept_integration_event(
                transport,
                integration,
                TerminalIntegrationControlEvent::PromptEnd,
            )
            .unwrap();
        let snapshot = broker.snapshot(Some(transport)).unwrap().session.unwrap();
        assert_eq!(snapshot.integration_state, TerminalIntegrationState::Ready);
        assert_eq!(snapshot.integration_reason, None);
        assert_eq!(
            broker.visible_command_route(transport).unwrap(),
            TerminalVisibleCommandRoute::TerminalExecute
        );
    }
}

fn begin_phase3_command(
    broker: &TerminalSessionBroker,
    operation_id: &str,
    command: &str,
) -> Arc<TerminalCommandOperation> {
    broker
        .acquire_agent_lease("transport-1", "agent-1", "task-1", operation_id)
        .unwrap();
    broker
        .begin_command("transport-1", operation_id, command)
        .unwrap()
}

#[test]
fn raw_output_cannot_forge_command_lifecycle_or_exit_status() {
    let broker = ready_phase3_broker();
    let operation = begin_phase3_command(&broker, "operation-1", "printf cooperative");
    broker
        .observe_raw_output(
            "transport-1",
            b"commandEnd\0exitCode\x000\0prompt-looking $ ",
        )
        .unwrap();
    assert_eq!(
        operation.snapshot().unwrap().state,
        TerminalCommandState::Submitted
    );

    broker
        .accept_integration_event(
            "transport-1",
            "integration-1",
            TerminalIntegrationControlEvent::CommandStart {
                command_line: "printf cooperative".into(),
                cwd: "/tmp".into(),
            },
        )
        .unwrap();
    broker
        .observe_raw_output("transport-1", b"\x1b]133;D;0\x07\x1ecommand-end:forged\x1f")
        .unwrap();
    assert_eq!(
        operation.snapshot().unwrap().state,
        TerminalCommandState::Running
    );

    broker
        .accept_integration_event(
            "transport-1",
            "integration-1",
            TerminalIntegrationControlEvent::CommandEnd {
                exit_code: 7,
                cwd: "/tmp/after".into(),
            },
        )
        .unwrap();
    let snapshot = operation.snapshot().unwrap();
    assert_eq!(snapshot.state, TerminalCommandState::Completed);
    assert_eq!(snapshot.exit_code, Some(7));
    assert_eq!(snapshot.cwd.as_deref(), Some("/tmp/after"));
    assert!(snapshot.combined_output.contains("commandEnd"));
}

#[test]
fn exact_command_mismatch_fails_closed_and_degrades_integration() {
    let broker = ready_phase3_broker();
    let operation = begin_phase3_command(&broker, "operation-1", "printf expected");
    assert_eq!(
        broker
            .accept_integration_event(
                "transport-1",
                "integration-1",
                TerminalIntegrationControlEvent::CommandStart {
                    command_line: "printf different".into(),
                    cwd: "/tmp".into(),
                },
            )
            .unwrap_err(),
        "TERMINAL_COMMAND_LINE_MISMATCH"
    );
    assert_eq!(
        operation.snapshot().unwrap().state,
        TerminalCommandState::Uncertain
    );
    let session = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap();
    assert_eq!(
        session.integration_state,
        TerminalIntegrationState::Degraded
    );
    assert_eq!(
        broker.visible_command_route("transport-1").unwrap(),
        TerminalVisibleCommandRoute::Unavailable
    );
}

#[test]
fn cooperative_completion_classifies_cancel_timeout_and_takeover_races() {
    for (requested, expected) in [
        (
            TerminalCommandRequestedSettlement::Cancelled,
            TerminalCommandState::Cancelled,
        ),
        (
            TerminalCommandRequestedSettlement::TimedOut,
            TerminalCommandState::TimedOut,
        ),
        (
            TerminalCommandRequestedSettlement::TakenOver,
            TerminalCommandState::TakenOver,
        ),
    ] {
        let broker = ready_phase3_broker();
        let operation = begin_phase3_command(&broker, "operation-1", "sleep 60");
        broker
            .accept_integration_event(
                "transport-1",
                "integration-1",
                TerminalIntegrationControlEvent::CommandStart {
                    command_line: "sleep 60".into(),
                    cwd: "/tmp".into(),
                },
            )
            .unwrap();
        assert!(operation.request_settlement(requested).unwrap());
        assert!(!operation.request_settlement(requested).unwrap());
        broker
            .accept_integration_event(
                "transport-1",
                "integration-1",
                TerminalIntegrationControlEvent::CommandEnd {
                    exit_code: 130,
                    cwd: "/tmp".into(),
                },
            )
            .unwrap();
        let snapshot = operation.snapshot().unwrap();
        assert_eq!(snapshot.state, expected);
        assert_eq!(snapshot.exit_code, Some(130));
    }
}

#[test]
fn reconnect_and_control_loss_make_inflight_commands_uncertain_without_replay() {
    let broker = ready_phase3_broker();
    let operation = begin_phase3_command(&broker, "operation-1", "touch side-effect");
    let writes = Arc::new(Mutex::new(0_u32));
    let written = Arc::clone(&writes);
    broker
        .admit_terminal_input(
            "transport-1",
            TerminalBrokerInputSource::Agent {
                agent_session_id: "agent-1".into(),
                task_id: "task-1".into(),
                operation_id: "operation-1".into(),
            },
            TerminalInputKind::Text,
            b"touch side-effect\n",
            move || {
                *written.lock().unwrap() += 1;
                Ok(())
            },
        )
        .unwrap();
    broker
        .attach_transport(
            "transport-2",
            Some("transport-1"),
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap();
    assert_eq!(
        operation.snapshot().unwrap().state,
        TerminalCommandState::Uncertain
    );
    assert_eq!(
        *writes.lock().unwrap(),
        1,
        "reconnect replayed terminal input"
    );
    assert_eq!(
        broker.visible_command_route("transport-2").unwrap(),
        TerminalVisibleCommandRoute::Unavailable
    );

    let broker = ready_phase3_broker();
    let operation = begin_phase3_command(&broker, "operation-2", "external-side-effect");
    broker
        .integration_channel_closed("transport-1", "integration-1", "controlChannelClosed")
        .unwrap();
    assert_eq!(
        operation.snapshot().unwrap().state,
        TerminalCommandState::Uncertain
    );
}

#[test]
fn phase3_rollout_dependencies_and_rollback_are_frozen_and_fail_safe() {
    let broker = ready_phase3_broker();
    let operation = begin_phase3_command(&broker, "operation-1", "state-changing-command");
    broker
        .apply_trusted_phase3_rollout(
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
        )
        .unwrap();
    assert_eq!(
        operation.snapshot().unwrap().state,
        TerminalCommandState::Uncertain
    );
    let snapshot = broker.snapshot(Some("transport-1")).unwrap();
    assert!(snapshot.shell_integration_rollout.enabled);
    assert!(!snapshot.terminal_execute_rollout.enabled);
    assert_eq!(
        broker.visible_command_route("transport-1").unwrap(),
        TerminalVisibleCommandRoute::Unavailable
    );

    broker
        .apply_trusted_phase3_rollout(
            true,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
        )
        .unwrap();
    let snapshot = broker.snapshot(Some("transport-1")).unwrap();
    assert!(!snapshot.shell_integration_rollout.enabled);
    assert!(!snapshot.terminal_execute_rollout.enabled);
    assert!(snapshot.terminal_execute_rollout.requested);
    assert!(!snapshot.terminal_execute_rollout.prerequisite_satisfied);
    assert_eq!(
        broker.visible_command_route("transport-1").unwrap(),
        TerminalVisibleCommandRoute::Unavailable
    );
}

#[test]
fn effective_local_shell_integration_respects_environment_before_runtime_configuration() {
    let broker = TerminalSessionBroker::default();
    assert!(broker
        .effective_local_shell_integration_enabled_with_env(|_| Err(std::env::VarError::NotPresent))
        .unwrap());
    assert!(!broker
        .effective_local_shell_integration_enabled_with_env(|name| {
            if name == TERMINAL_SHELL_INTEGRATION_ENVIRONMENT_VARIABLE {
                Ok("0".into())
            } else {
                Err(std::env::VarError::NotPresent)
            }
        })
        .unwrap());
    assert!(!broker
        .effective_local_shell_integration_enabled_with_env(|name| {
            if name == TERMINAL_BROKER_ENVIRONMENT_VARIABLE {
                Ok("0".into())
            } else {
                Err(std::env::VarError::NotPresent)
            }
        })
        .unwrap());
    assert!(broker
        .effective_local_shell_integration_enabled_with_env(|name| {
            if name == TERMINAL_SHELL_INTEGRATION_ENVIRONMENT_VARIABLE {
                Ok("invalid".into())
            } else {
                Err(std::env::VarError::NotPresent)
            }
        })
        .is_err());

    broker
        .apply_trusted_phase3_rollout(
            true,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
        )
        .unwrap();
    assert!(!broker
        .effective_local_shell_integration_enabled_with_env(|_| Ok("1".into()))
        .unwrap());
}

#[test]
fn command_capture_is_scoped_bounded_and_does_not_truncate_display() {
    let broker = ready_phase3_broker();
    broker.observe_raw_output("transport-1", b"before").unwrap();
    let operation = begin_phase3_command(&broker, "operation-1", "printf payload");
    broker
        .accept_integration_event(
            "transport-1",
            "integration-1",
            TerminalIntegrationControlEvent::CommandStart {
                command_line: "printf payload".into(),
                cwd: "/tmp".into(),
            },
        )
        .unwrap();
    broker
        .observe_raw_output("transport-1", b"0123456789abcdefghijklmnopqrstuvwxyz")
        .unwrap();
    broker
        .accept_integration_event(
            "transport-1",
            "integration-1",
            TerminalIntegrationControlEvent::CommandEnd {
                exit_code: 0,
                cwd: "/tmp".into(),
            },
        )
        .unwrap();
    let snapshot = operation.snapshot().unwrap();
    assert_eq!(snapshot.combined_output.len(), 32);
    assert!(snapshot.capture_truncated);
    assert!(!snapshot.combined_output.contains("before"));
    let display = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap()
        .subscribers
        .display;
    assert_eq!(display.observed_bytes, 42);
}

#[test]
fn remote_rollout_rejects_unintegrated_ssh_and_keeps_reconnect_generation_safe() {
    let broker = TerminalSessionBroker::phase4_enabled_for_test(256);
    let first = broker
        .attach_transport(
            "user-ssh-1",
            None,
            TerminalTransportKind::SshPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        broker.remote_visible_command_route("user-ssh-1").unwrap(),
        TerminalVisibleCommandRoute::Unavailable,
        "an ordinary SSH terminal is unavailable until its integration reaches a Prompt boundary"
    );

    broker.mark_output_ready("user-ssh-1").unwrap();
    broker
        .close_transport(
            "user-ssh-1",
            TerminalGenerationCloseReason::TransportDisconnected,
        )
        .unwrap();
    let second = broker
        .attach_transport(
            "user-ssh-2",
            Some("user-ssh-1"),
            TerminalTransportKind::SshPty,
            TerminalGeometry::new(100, 30),
        )
        .unwrap()
        .unwrap();

    assert_eq!(second.terminal_session_id, first.terminal_session_id);
    assert_eq!(second.terminal_generation, first.terminal_generation + 1);
    assert_eq!(broker.metadata_counts().2, 0);
    assert!(broker.observe_raw_output("user-ssh-1", b"stale").is_err());
}

#[test]
fn ready_user_ssh_transport_is_the_remote_visible_command_route() {
    let broker = TerminalSessionBroker::phase4_enabled_for_test(256);
    attach_ready_user_ssh_transport(&broker, "user-ssh");

    assert_eq!(
        broker.remote_visible_command_route("user-ssh").unwrap(),
        TerminalVisibleCommandRoute::TerminalExecute,
        "a ready ordinary SSH transport must be the boundTerminal execution target"
    );
}

#[test]
fn ready_user_ssh_transport_runs_a_command_under_an_agent_lease() {
    let broker = TerminalSessionBroker::phase4_enabled_for_test(256);
    attach_ready_user_ssh_transport(&broker, "user-ssh");
    let lease = broker
        .acquire_agent_lease("user-ssh", "agent-session-1", "task-1", "operation-1")
        .unwrap()
        .unwrap();

    let operation = broker
                .begin_command("user-ssh", "operation-1", "printf source-shell")
                .unwrap_or_else(|error| {
                    panic!(
                        "ordinary SSH transport rejected terminal_execute after acquiring its Agent lease: {error}"
                    )
                });
    assert_eq!(
        broker.remote_visible_command_route("user-ssh").unwrap(),
        TerminalVisibleCommandRoute::Unavailable,
        "an active command must make the shared source terminal busy"
    );
    broker
        .accept_integration_event(
            "user-ssh",
            "integration-user-ssh",
            TerminalIntegrationControlEvent::CommandStart {
                command_line: "printf source-shell".into(),
                cwd: "/home/tester".into(),
            },
        )
        .unwrap();
    broker
        .observe_raw_output("user-ssh", b"source-shell")
        .unwrap();
    broker
        .accept_integration_event(
            "user-ssh",
            "integration-user-ssh",
            TerminalIntegrationControlEvent::CommandEnd {
                exit_code: 0,
                cwd: "/home/tester".into(),
            },
        )
        .unwrap();

    let snapshot = operation.snapshot().unwrap();
    assert_eq!(snapshot.state, TerminalCommandState::Completed);
    assert_eq!(snapshot.exit_code, Some(0));
    assert_eq!(snapshot.combined_output, "source-shell");
    broker
        .retire_command("user-ssh", &snapshot.command_id)
        .unwrap();
    assert!(broker
        .release_agent_lease("user-ssh", "agent-session-1", "task-1", "operation-1",)
        .unwrap());
    assert!(!lease.lease_id.is_empty());
}

#[test]
fn ordinary_ssh_route_rejects_prompt_busy_and_non_user_lease_states() {
    let broker = TerminalSessionBroker::phase4_enabled_for_test(256);
    attach_ready_user_ssh_transport(&broker, "user-ssh");
    broker
        .accept_integration_event(
            "user-ssh",
            "integration-user-ssh",
            TerminalIntegrationControlEvent::PromptStart {
                cwd: "/home/tester".into(),
            },
        )
        .unwrap();
    assert_eq!(
        broker.remote_visible_command_route("user-ssh").unwrap(),
        TerminalVisibleCommandRoute::Unavailable
    );
    assert!(broker
        .acquire_agent_lease("user-ssh", "agent-session-1", "task-1", "operation-busy")
        .unwrap_err()
        .starts_with("TERMINAL_VISIBLE_COMMAND_BUSY"));
    broker
        .accept_integration_event(
            "user-ssh",
            "integration-user-ssh",
            TerminalIntegrationControlEvent::PromptEnd,
        )
        .unwrap();
    broker
        .acquire_agent_lease("user-ssh", "agent-session-1", "task-1", "operation-1")
        .unwrap();
    assert_eq!(
        broker.remote_visible_command_route("user-ssh").unwrap(),
        TerminalVisibleCommandRoute::Unavailable,
        "route admission requires the current Broker lease owner to remain the user"
    );
}

#[test]
fn ordinary_ssh_route_rejects_failed_integration() {
    let broker = TerminalSessionBroker::phase4_enabled_for_test(256);
    broker
        .attach_transport(
            "user-ssh",
            None,
            TerminalTransportKind::SshPty,
            TerminalGeometry::new(100, 30),
        )
        .unwrap();
    broker
        .mark_integration_unavailable("user-ssh", TerminalShellKind::Bash, "fixtureUnavailable")
        .unwrap();
    assert_eq!(
        broker.remote_visible_command_route("user-ssh").unwrap(),
        TerminalVisibleCommandRoute::Unavailable
    );
}

#[test]
fn remote_rollout_disable_keeps_user_transport_open_and_makes_inflight_uncertain() {
    let broker = TerminalSessionBroker::phase4_enabled_for_test(256);
    attach_ready_user_ssh_transport(&broker, "user-ssh");
    broker
        .acquire_agent_lease("user-ssh", "agent-session-1", "task-1", "operation-1")
        .unwrap();
    let operation = broker
        .begin_command("user-ssh", "operation-1", "side-effect")
        .unwrap();

    broker
        .apply_trusted_rollout(
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
            false,
            TerminalBrokerRolloutSource::Test,
        )
        .unwrap();

    assert_eq!(
        operation.snapshot().unwrap().state,
        TerminalCommandState::Uncertain
    );
    assert_eq!(
        broker.remote_visible_command_route("user-ssh").unwrap(),
        TerminalVisibleCommandRoute::Unavailable
    );
    let snapshot = broker.snapshot(Some("user-ssh")).unwrap().session.unwrap();
    assert!(
        snapshot.open,
        "rollout disable must not close the user SSH transport"
    );
    assert_eq!(snapshot.close_reason, None);
    assert!(matches!(
        snapshot.lease.unwrap().owner,
        TerminalLeaseOwner::User { .. }
    ));
    assert!(broker
        .admit_terminal_input(
            "user-ssh",
            TerminalBrokerInputSource::Agent {
                agent_session_id: "agent-session-1".into(),
                task_id: "task-1".into(),
                operation_id: "operation-1".into(),
            },
            TerminalInputKind::Text,
            b"must-not-write\n",
            || panic!("rollout-disabled Agent input must not reach the user transport"),
        )
        .unwrap_err()
        .starts_with("TERMINAL_VISIBLE_COMMAND_UNAVAILABLE"));
    broker
        .observe_raw_output("user-ssh", b"user transport remains usable")
        .unwrap();
}

#[test]
fn ordinary_ssh_disconnect_marks_inflight_uncertain_and_rejects_stale_input() {
    let broker = TerminalSessionBroker::phase4_enabled_for_test(256);
    attach_ready_user_ssh_transport(&broker, "user-ssh");
    broker
        .acquire_agent_lease("user-ssh", "agent-session-1", "task-1", "operation-1")
        .unwrap();
    let operation = broker
        .begin_command("user-ssh", "operation-1", "side-effect")
        .unwrap();
    broker
        .close_transport(
            "user-ssh",
            TerminalGenerationCloseReason::TransportDisconnected,
        )
        .unwrap();

    assert_eq!(
        operation.snapshot().unwrap().state,
        TerminalCommandState::Uncertain
    );
    assert!(broker
        .admit_terminal_input(
            "user-ssh",
            TerminalBrokerInputSource::Agent {
                agent_session_id: "agent-session-1".into(),
                task_id: "task-1".into(),
                operation_id: "operation-1".into(),
            },
            TerminalInputKind::Text,
            b"must-not-replay\n",
            || panic!("stale Agent input must not reach the disconnected transport"),
        )
        .is_err());
}

#[test]
fn remote_visible_commands_do_not_publish_unaccepted_interactive_tools() {
    let broker = TerminalSessionBroker::phase5_enabled_for_test(4_096);
    let rollout = broker.snapshot(None).unwrap();
    assert!(rollout.remote_bound_terminal_rollout.enabled);
    assert!(rollout.interactive_tools_rollout.enabled);
    assert!(!rollout.remote_interactive_tools_rollout.enabled);

    attach_ready_user_ssh_transport(&broker, "user-ssh-visible-only");
    broker.mark_output_ready("user-ssh-visible-only").unwrap();

    assert_eq!(
        broker
            .remote_visible_command_route("user-ssh-visible-only")
            .unwrap(),
        TerminalVisibleCommandRoute::TerminalExecute
    );
    assert_eq!(
        broker.screen_snapshot("user-ssh-visible-only").unwrap_err(),
        "TERMINAL_SCREEN_UNAVAILABLE"
    );
}

#[test]
fn interactive_screen_wait_tracks_output_text_resize_and_alternate_buffer() {
    let broker = TerminalSessionBroker::phase5_enabled_for_test(4_096);
    broker
        .attach_transport(
            "interactive-transport",
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(20, 4),
        )
        .unwrap()
        .unwrap();
    let initial = broker.screen_snapshot("interactive-transport").unwrap();
    assert_eq!((initial.columns, initial.rows), (20, 4));

    let waiter = {
        let broker = broker.clone();
        std::thread::spawn(move || {
            broker
                .wait_terminal(
                    "interactive-transport",
                    TerminalWaitRequest {
                        after_screen_version: Some(initial.screen_version),
                        after_output_sequence: None,
                        after_lifecycle_sequence: None,
                        text: None,
                        case_sensitive: false,
                        idle: None,
                        timeout: Duration::from_secs(2),
                    },
                )
                .unwrap()
        })
    };
    broker
        .observe_raw_output(
            "interactive-transport",
            b"Select: [y/N]\x1b[?1049hmenu\x1b[2;4H",
        )
        .unwrap();
    let changed = waiter.join().unwrap();
    assert_eq!(changed.reason, TerminalWaitReason::ScreenChanged);
    let snapshot = changed.snapshot.unwrap();
    assert_eq!(snapshot.active_buffer, TerminalScreenBuffer::Alternate);
    assert_eq!((snapshot.cursor.row, snapshot.cursor.column), (1, 3));

    let found = broker
        .wait_terminal(
            "interactive-transport",
            TerminalWaitRequest {
                after_screen_version: None,
                after_output_sequence: None,
                after_lifecycle_sequence: None,
                text: Some("MENU".into()),
                case_sensitive: false,
                idle: None,
                timeout: Duration::from_secs(1),
            },
        )
        .unwrap();
    assert_eq!(found.reason, TerminalWaitReason::TextFound);
    broker
        .observe_raw_output("interactive-transport", b"\x1b[?1049lREPL> ready")
        .unwrap();
    assert_eq!(
        broker
            .screen_snapshot("interactive-transport")
            .unwrap()
            .active_buffer,
        TerminalScreenBuffer::Primary
    );

    let before_resize = broker.screen_snapshot("interactive-transport").unwrap();
    broker
        .resize("interactive-transport", TerminalGeometry::new(32, 6))
        .unwrap();
    let after_resize = broker.screen_snapshot("interactive-transport").unwrap();
    assert!(after_resize.screen_version > before_resize.screen_version);
    assert_eq!((after_resize.columns, after_resize.rows), (32, 6));
    assert_eq!(after_resize.content.len(), 6);
}

#[test]
fn interactive_wait_observes_idle_and_terminal_closure_without_replay() {
    let broker = TerminalSessionBroker::phase5_enabled_for_test(4_096);
    broker
        .attach_transport(
            "interactive-close",
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(40, 5),
        )
        .unwrap()
        .unwrap();
    broker
        .observe_raw_output("interactive-close", b"working")
        .unwrap();
    let idle = broker
        .wait_terminal(
            "interactive-close",
            TerminalWaitRequest {
                after_screen_version: None,
                after_output_sequence: None,
                after_lifecycle_sequence: None,
                text: None,
                case_sensitive: false,
                idle: Some(Duration::from_millis(5)),
                timeout: Duration::from_secs(1),
            },
        )
        .unwrap();
    assert_eq!(idle.reason, TerminalWaitReason::Idle);

    let (started, attached_receiver) = std::sync::mpsc::channel();
    let waiter = {
        let broker = broker.clone();
        std::thread::spawn(move || {
            broker
                .wait_terminal_observed(
                    "interactive-close",
                    TerminalWaitRequest {
                        after_screen_version: Some(u64::MAX - 1),
                        after_output_sequence: None,
                        after_lifecycle_sequence: None,
                        text: None,
                        case_sensitive: false,
                        idle: None,
                        timeout: Duration::from_secs(2),
                    },
                    || started.send(()).unwrap(),
                )
                .unwrap()
        })
    };
    attached_receiver
        .recv_timeout(Duration::from_secs(1))
        .expect("waiter did not attach before close");
    broker
        .close_transport(
            "interactive-close",
            TerminalGenerationCloseReason::UserClosed,
        )
        .unwrap();
    let closed = waiter.join().unwrap();
    assert_eq!(closed.reason, TerminalWaitReason::Closed);
    assert!(!closed.open);
    assert!(closed.snapshot.is_none());
}

#[test]
fn wait_terminal_slice_only_records_timeout_counter_when_requested() {
    let broker = TerminalSessionBroker::phase5_enabled_for_test(4_096);
    broker
        .attach_transport(
            "wait-slice-counter",
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap()
        .unwrap();
    let request = TerminalWaitRequest {
        after_screen_version: Some(u64::MAX - 1),
        after_output_sequence: None,
        after_lifecycle_sequence: None,
        text: None,
        case_sensitive: false,
        idle: None,
        timeout: Duration::from_millis(1),
    };
    let intermediate = broker
        .wait_terminal_slice("wait-slice-counter", request.clone(), false)
        .unwrap();
    assert_eq!(intermediate.reason, TerminalWaitReason::TimedOut);
    assert_eq!(broker.counters.timeout.load(Ordering::Relaxed), 0);

    let final_slice = broker
        .wait_terminal_slice("wait-slice-counter", request, true)
        .unwrap();
    assert_eq!(final_slice.reason, TerminalWaitReason::TimedOut);
    assert_eq!(broker.counters.timeout.load(Ordering::Relaxed), 1);
}

#[test]
fn drain_decoded_output_handles_invalid_bytes_and_trailing_incomplete_utf8() {
    let mut pending = vec![b'a', 0xff, 0xfe, b'b', 0xe2, 0x82];
    let mut output = String::new();
    crate::drain_decoded_output(&mut pending, &mut output);
    assert_eq!(output, "a\u{FFFD}\u{FFFD}b");
    assert_eq!(pending, vec![0xe2, 0x82]);

    pending.push(0xac);
    crate::drain_decoded_output(&mut pending, &mut output);
    assert_eq!(output, "a\u{FFFD}\u{FFFD}b€");
    assert!(pending.is_empty());
}

#[test]
fn integration_channel_closed_wakes_waiting_prompt_observers_and_close_frees_buffers() {
    let broker = TerminalSessionBroker::phase5_enabled_for_test(4096);
    let attachment = broker
        .attach_transport(
            "close-wake-transport",
            None,
            TerminalTransportKind::LocalPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap()
        .unwrap();
    broker
        .register_integration_channel("close-wake-transport", "int-wake", TerminalShellKind::Bash)
        .unwrap();
    broker
        .observe_raw_output_discard("close-wake-transport", &vec![b'x'; 4096])
        .unwrap();

    broker
        .accept_integration_event(
            "close-wake-transport",
            "int-wake",
            TerminalIntegrationControlEvent::Ready {
                shell: TerminalShellKind::Bash,
            },
        )
        .unwrap();
    broker
        .accept_integration_event(
            "close-wake-transport",
            "int-wake",
            TerminalIntegrationControlEvent::PromptStart { cwd: "/tmp".into() },
        )
        .unwrap();
    broker
        .accept_integration_event(
            "close-wake-transport",
            "int-wake",
            TerminalIntegrationControlEvent::PromptEnd,
        )
        .unwrap();
    broker
        .acquire_agent_lease("close-wake-transport", "agent-1", "task-1", "op-wake")
        .unwrap();
    let operation = broker
        .begin_command("close-wake-transport", "op-wake", "echo hi")
        .unwrap();

    let waiter = {
        let broker = broker.clone();
        std::thread::spawn(move || {
            let started = Instant::now();
            let result = broker
                .wait_command_prompt(&operation, Duration::from_secs(3))
                .unwrap();
            (result, started.elapsed())
        })
    };
    std::thread::sleep(Duration::from_millis(30));
    broker
        .integration_channel_closed("close-wake-transport", "int-wake", "controlChannelClosed")
        .unwrap();
    let (ready, elapsed) = waiter.join().unwrap();
    assert!(!ready);
    assert!(
        elapsed < Duration::from_secs(1),
        "integration_channel_closed should wake waiters immediately, elapsed={elapsed:?}"
    );

    broker
        .close_transport(
            "close-wake-transport",
            TerminalGenerationCloseReason::UserClosed,
        )
        .unwrap();
    let state = broker.lock().unwrap();
    let slot = state.sessions.get(&attachment.terminal_session_id).unwrap();
    let record = slot.lock().unwrap();
    assert_eq!(record.replay.capacity(), 0);
    assert_eq!(record.capture.capacity(), 0);
}

#[test]
fn interactive_agent_input_rejects_chunk_split_destructive_and_remote_privilege_commands() {
    let broker = TerminalSessionBroker::phase5_enabled_for_test(4096);
    broker
        .apply_trusted_rollout(
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
            true,
            TerminalBrokerRolloutSource::Test,
        )
        .unwrap();
    broker
        .attach_transport(
            "ssh-guard-transport",
            None,
            TerminalTransportKind::SshPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap();
    broker
        .register_integration_channel("ssh-guard-transport", "int-ssh", TerminalShellKind::Bash)
        .unwrap();
    broker
        .accept_integration_event(
            "ssh-guard-transport",
            "int-ssh",
            TerminalIntegrationControlEvent::Ready {
                shell: TerminalShellKind::Bash,
            },
        )
        .unwrap();
    broker
        .acquire_agent_interactive_lease("ssh-guard-transport", "agent-1", "task-1", "op-guard")
        .unwrap();
    let source = TerminalBrokerInputSource::Agent {
        agent_session_id: "agent-1".into(),
        task_id: "task-1".into(),
        operation_id: "op-guard".into(),
    };
    broker
        .admit_terminal_input(
            "ssh-guard-transport",
            source.clone(),
            TerminalInputKind::Text,
            b"rm ",
            || Ok(()),
        )
        .unwrap();
    broker
        .admit_terminal_input(
            "ssh-guard-transport",
            source.clone(),
            TerminalInputKind::Text,
            b"-rf ",
            || Ok(()),
        )
        .unwrap();
    let err = broker
        .admit_terminal_input(
            "ssh-guard-transport",
            source.clone(),
            TerminalInputKind::Text,
            b"/",
            || Ok(()),
        )
        .unwrap_err();
    assert!(err.contains("AGENT_CRITICAL_OPERATION_DENIED"), "{err}");

    // Ctrl-C clears the guard buffer, then split `s` + `udo id` is rejected on SSH.
    broker
        .admit_terminal_input(
            "ssh-guard-transport",
            source.clone(),
            TerminalInputKind::Interrupt,
            b"\x03",
            || Ok(()),
        )
        .unwrap();
    broker
        .admit_terminal_input(
            "ssh-guard-transport",
            source.clone(),
            TerminalInputKind::Text,
            b"s",
            || Ok(()),
        )
        .unwrap();
    let err = broker
        .admit_terminal_input(
            "ssh-guard-transport",
            source,
            TerminalInputKind::Text,
            b"udo id",
            || Ok(()),
        )
        .unwrap_err();
    assert_eq!(err, crate::agent_runtime::REMOTE_PRIVILEGE_DENIED);
}

#[test]
fn observe_display_delivery_switches_from_plain_to_sequenced_after_snapshot() {
    let broker = TerminalSessionBroker::enabled_for_test(8, 4096, 4096);
    let attachment = broker
        .attach_transport(
            "display-route-transport",
            None,
            TerminalTransportKind::SshPty,
            TerminalGeometry::new(80, 24),
        )
        .unwrap()
        .unwrap();

    let first = broker
        .observe_display_delivery("display-route-transport", "before-restore\r\n")
        .unwrap()
        .unwrap();
    assert!(matches!(
        first,
        TerminalDisplayDelivery::Plain(ref text) if text == "before-restore\r\n"
    ));

    let snapshot = broker
        .terminal_display_snapshot(
            "display-route-transport",
            &attachment.terminal_session_id,
            attachment.terminal_generation,
        )
        .unwrap();
    assert_eq!(snapshot.through_sequence, 1);

    let second = broker
        .observe_display_delivery("display-route-transport", "after-restore\r\n")
        .unwrap()
        .unwrap();
    assert!(matches!(
        second,
        TerminalDisplayDelivery::Sequenced(ref frame)
            if frame.sequence == 2 && frame.text == "after-restore\r\n"
    ));
}

#[test]
fn uncertain_started_foreground_command_allows_explicit_user_handoff_without_settling() {
    let broker = ready_phase3_broker();
    let operation = begin_phase3_command(&broker, "operation-1", "git log");
    let command_id = operation.command_id().unwrap();
    {
        let mut data = operation.lock().unwrap();
        data.native_protocol = true;
        data.intent.identity.agent_session_id = "agent-1".into();
        data.intent.identity.operation_id = "operation-1".into();
        data.integration_id = Some("integration-1".into());
        data.lifecycle.apply(CommandEvent::ConfirmInput).unwrap();
        data.lifecycle
            .apply(CommandEvent::AttemptSubmission)
            .unwrap();
        data.lifecycle.apply(CommandEvent::Started).unwrap();
    }
    operation
        .request_settlement(TerminalCommandRequestedSettlement::TimedOut)
        .unwrap();

    let rev_before = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap()
        .integration_state_revision;
    assert!(broker
        .mark_command_uncertain("transport-1", &command_id)
        .unwrap());
    let snap_uncertain = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap();
    assert!(
        snap_uncertain.integration_state_revision > rev_before,
        "mark_command_uncertain must advance integration_state_revision"
    );
    assert_eq!(
        snap_uncertain
            .input_observation
            .active_command
            .as_ref()
            .unwrap()
            .phase,
        CommandPhase::Uncertain
    );
    assert_eq!(
        snap_uncertain
            .input_observation
            .active_command
            .as_ref()
            .unwrap()
            .execution_evidence,
        TerminalCommandExecutionEvidence::StartObserved
    );

    // Before handoff, user 'q' is blocked.
    assert!(broker
        .admit_terminal_input(
            "transport-1",
            TerminalBrokerInputSource::User,
            TerminalInputKind::Text,
            b"q",
            || panic!("user input must stay blocked before explicit handoff"),
        )
        .is_err());

    // Wrong owner is rejected.
    assert!(broker
        .handoff_uncertain_foreground_to_user("transport-1", "other-agent", "operation-1")
        .is_err());

    // Explicit user handoff unlocks foreground keyboard without settling the command.
    assert!(broker
        .handoff_uncertain_foreground_to_user("transport-1", "agent-1", "operation-1")
        .unwrap());
    let snap_handed_off = broker
        .snapshot(Some("transport-1"))
        .unwrap()
        .session
        .unwrap();
    assert!(snap_handed_off.input_observation.foreground_handoff_active);
    assert!(snap_handed_off.input_observation.active_command.is_some());
    assert!(matches!(
        snap_handed_off.lease.as_ref().unwrap().owner,
        TerminalLeaseOwner::User { .. }
    ));
    assert!(!operation.lock().unwrap().lifecycle.ended());

    // New agent leases remain blocked while user controls foreground.
    assert_eq!(
        broker
            .acquire_agent_lease("transport-1", "agent-2", "task-2", "operation-2")
            .unwrap_err(),
        "TERMINAL_BROKER_LEASE_BUSY"
    );

    // User can now send 'q' to exit less.
    let mut written = Vec::new();
    broker
        .admit_terminal_input(
            "transport-1",
            TerminalBrokerInputSource::User,
            TerminalInputKind::Text,
            b"q",
            || {
                written.extend_from_slice(b"q");
                Ok(())
            },
        )
        .unwrap();
    assert_eq!(written, b"q");
}

#[test]
fn uncertain_unstarted_command_rejects_foreground_handoff() {
    let broker = ready_phase3_broker();
    let operation = begin_phase3_command(&broker, "operation-1", "git log");
    let command_id = operation.command_id().unwrap();
    {
        let mut data = operation.lock().unwrap();
        data.native_protocol = true;
        data.intent.identity.agent_session_id = "agent-1".into();
        data.intent.identity.operation_id = "operation-1".into();
        data.integration_id = Some("integration-1".into());
        data.lifecycle.apply(CommandEvent::ConfirmInput).unwrap();
        data.lifecycle
            .apply(CommandEvent::AttemptSubmission)
            .unwrap();
    }
    operation
        .request_settlement(TerminalCommandRequestedSettlement::TimedOut)
        .unwrap();
    broker
        .mark_command_uncertain("transport-1", &command_id)
        .unwrap();
    assert!(broker
        .handoff_uncertain_foreground_to_user("transport-1", "agent-1", "operation-1")
        .is_err());
    assert!(broker
        .admit_terminal_input(
            "transport-1",
            TerminalBrokerInputSource::User,
            TerminalInputKind::Text,
            b"q",
            || panic!("unstarted uncertain command must not admit user input"),
        )
        .is_err());
}
