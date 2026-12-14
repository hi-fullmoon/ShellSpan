    use super::*;
    use crate::models::{
        ManagedSession, SessionCommand, SessionCommandSender, SessionIdentity, SessionStatus,
        SessionTerminalKind, StatusEvent,
    };
    use crate::terminal_broker::{TerminalGeometry, TerminalSessionBroker, TerminalTransportKind};
    use crossbeam_channel::{unbounded, Receiver};
    use std::sync::atomic::AtomicBool;

    fn sessions() -> (SessionManager, Receiver<SessionCommand>) {
        let sessions = SessionManager::default();
        let (sender, receiver) = unbounded();
        sessions
            .insert(
                "terminal-1".into(),
                ManagedSession {
                    sender: SessionCommandSender::Event(sender),
                    waker: None,
                    output_state_sender: None,
                    status: StatusEvent {
                        session_id: "terminal-1".into(),
                        status: SessionStatus::Connected,
                        message: None,
                    },
                    output_ready: Arc::new(AtomicBool::new(true)),
                    output_paused: Arc::new(AtomicBool::new(false)),
                    terminal_kind: SessionTerminalKind::Local,
                    identity: SessionIdentity {
                        title: "Local".into(),
                        host: "local".into(),
                        port: 0,
                        username: "tester".into(),
                    },
                },
            )
            .unwrap();
        (sessions, receiver)
    }

    fn acquire(manager: &TerminalLeaseManager) {
        manager
            .acquire("terminal-1", "agent-1", "task-1", "operation-1", None)
            .unwrap();
    }

    fn disabled_broker_manager() -> TerminalLeaseManager {
        TerminalLeaseManager::new(TerminalSessionBroker::disabled_for_test())
    }

    #[test]
    fn single_owner_busy_wrong_owner_and_idempotent_release() {
        let manager = disabled_broker_manager();
        assert!(!manager.has_lease("terminal-1").unwrap());
        acquire(&manager);
        assert!(manager.has_lease("terminal-1").unwrap());
        assert!(manager
            .acquire("terminal-1", "agent-2", "task-2", "operation-2", None)
            .unwrap_err()
            .starts_with("TERMINAL_LEASE_BUSY:"));
        assert!(manager
            .release(
                "terminal-1",
                "agent-2",
                "task-1",
                "operation-1",
                TerminalLeaseReleaseReason::Cancelled,
            )
            .unwrap_err()
            .starts_with("TERMINAL_LEASE_OWNER_MISMATCH:"));
        assert!(manager
            .release(
                "terminal-1",
                "agent-1",
                "task-1",
                "operation-1",
                TerminalLeaseReleaseReason::Completed,
            )
            .unwrap());
        assert!(manager.has_lease("terminal-1").unwrap());
        manager.release_turn("agent-1").unwrap();
        assert!(!manager.has_lease("terminal-1").unwrap());
        assert!(!manager
            .release(
                "terminal-1",
                "agent-1",
                "task-1",
                "operation-1",
                TerminalLeaseReleaseReason::Completed,
            )
            .unwrap());
    }

    #[test]
    fn user_input_is_rejected_and_agent_operation_must_match() {
        let manager = disabled_broker_manager();
        let (sessions, receiver) = sessions();
        manager
            .write(
                &sessions,
                "terminal-1",
                "before".into(),
                TerminalInputSource::User,
            )
            .unwrap();
        acquire(&manager);
        assert!(manager
            .write(
                &sessions,
                "terminal-1",
                "blocked".into(),
                TerminalInputSource::User,
            )
            .unwrap_err()
            .starts_with("TERMINAL_INPUT_BLOCKED_BY_AGENT:"));
        assert!(manager
            .write(
                &sessions,
                "terminal-1",
                "wrong".into(),
                TerminalInputSource::Agent {
                    agent_session_id: "agent-1",
                    task_id: "task-1",
                    operation_id: "operation-2",
                },
            )
            .unwrap_err()
            .starts_with("TERMINAL_LEASE_OPERATION_MISMATCH:"));
        manager
            .write(
                &sessions,
                "terminal-1",
                "agent".into(),
                TerminalInputSource::Agent {
                    agent_session_id: "agent-1",
                    task_id: "task-1",
                    operation_id: "operation-1",
                },
            )
            .unwrap();
        let writes = receiver
            .try_iter()
            .filter_map(|command| match command {
                SessionCommand::Write(data) => Some(data),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(writes, vec!["before", "agent"]);
    }

    #[test]
    fn binary_user_input_preserves_bytes_and_respects_agent_ownership() {
        let manager = disabled_broker_manager();
        let (sessions, receiver) = sessions();
        let bytes = vec![0x1b, 0x5b, 0x80, 0xff];

        manager
            .write_binary(
                &sessions,
                "terminal-1",
                bytes.clone(),
                TerminalInputSource::User,
            )
            .unwrap();
        let SessionCommand::WriteBytes(received) = receiver.recv().unwrap() else {
            panic!("expected binary terminal input");
        };
        assert_eq!(received, bytes);

        acquire(&manager);
        assert!(manager
            .write_binary(
                &sessions,
                "terminal-1",
                vec![0x1b, 0x4d],
                TerminalInputSource::User,
            )
            .unwrap_err()
            .starts_with("TERMINAL_INPUT_BLOCKED_BY_AGENT:"));
    }

    #[test]
    fn user_input_stays_blocked_between_commands_until_turn_end() {
        let manager = disabled_broker_manager();
        let (sessions, receiver) = sessions();
        manager.begin_turn("terminal-1", "agent-1").unwrap();
        assert!(manager
            .write(
                &sessions,
                "terminal-1",
                "blocked before first command".into(),
                TerminalInputSource::User,
            )
            .unwrap_err()
            .starts_with("TERMINAL_INPUT_BLOCKED_BY_AGENT:"));
        acquire(&manager);
        manager
            .release(
                "terminal-1",
                "agent-1",
                "task-1",
                "operation-1",
                TerminalLeaseReleaseReason::Completed,
            )
            .unwrap();
        assert!(manager.has_lease("terminal-1").unwrap());
        assert!(manager
            .write(
                &sessions,
                "terminal-1",
                "blocked".into(),
                TerminalInputSource::User
            )
            .unwrap_err()
            .starts_with("TERMINAL_INPUT_BLOCKED_BY_AGENT:"));
        assert!(manager
            .acquire("terminal-1", "agent-2", "task-2", "operation-2", None)
            .unwrap_err()
            .starts_with("TERMINAL_LEASE_BUSY:"));
        manager
            .acquire("terminal-1", "agent-1", "task-1", "operation-2", None)
            .unwrap();
        manager
            .release(
                "terminal-1",
                "agent-1",
                "task-1",
                "operation-2",
                TerminalLeaseReleaseReason::Completed,
            )
            .unwrap();
        manager.release_turn("agent-1").unwrap();
        assert!(!manager.has_lease("terminal-1").unwrap());
        manager
            .write(
                &sessions,
                "terminal-1",
                "accepted".into(),
                TerminalInputSource::User,
            )
            .unwrap();
        assert_eq!(
            receiver
                .try_iter()
                .filter_map(|command| match command {
                    SessionCommand::Write(data) => Some(data),
                    _ => None,
                })
                .collect::<Vec<_>>(),
            vec!["accepted"]
        );
    }

    #[test]
    fn manual_action_hands_user_input_back_without_releasing_the_turn() {
        let broker = TerminalSessionBroker::enabled_for_test(8, 1024, 64);
        broker
            .attach_transport(
                "terminal-1",
                None,
                TerminalTransportKind::LocalPty,
                TerminalGeometry::new(80, 24),
            )
            .unwrap();
        let manager = TerminalLeaseManager::new(broker);
        let (sessions, receiver) = sessions();
        manager.begin_turn("terminal-1", "agent-1").unwrap();
        manager
            .begin_delegated_turn("terminal-1", "child-1", &["agent-1".into()])
            .unwrap();
        acquire(&manager);
        assert!(manager
            .with_manual_input("terminal-1", "agent-1", true, || Ok(()))
            .unwrap_err()
            .starts_with("TERMINAL_LEASE_BUSY:"));
        manager
            .release(
                "terminal-1",
                "agent-1",
                "task-1",
                "operation-1",
                TerminalLeaseReleaseReason::Completed,
            )
            .unwrap();
        manager
            .with_manual_input("terminal-1", "agent-1", true, || Ok(()))
            .unwrap();
        assert_eq!(
            manager.turn_owner("terminal-1").unwrap().as_deref(),
            Some("agent-1")
        );
        assert!(manager.begin_turn("terminal-1", "agent-2").is_err());
        for owner in ["agent-1", "child-1"] {
            assert!(manager
                .acquire("terminal-1", owner, "task-1", "verify", None)
                .unwrap_err()
                .starts_with("TERMINAL_LEASE_BUSY:"));
        }
        let fail_to_commit = || Err("commit failed".into());
        assert!(manager
            .with_manual_input::<()>("terminal-1", "agent-1", false, fail_to_commit)
            .is_err());
        let command = "pwd\r";
        manager
            .write(
                &sessions,
                "terminal-1",
                command.into(),
                TerminalInputSource::User,
            )
            .unwrap();
        assert!(
            matches!(receiver.try_recv().unwrap(), SessionCommand::Write(text) if text == command)
        );
        let interrupt = vec![0x03];
        manager
            .write_binary(
                &sessions,
                "terminal-1",
                interrupt.clone(),
                TerminalInputSource::User,
            )
            .unwrap();
        assert!(
            matches!(receiver.try_recv().unwrap(), SessionCommand::WriteBytes(bytes) if bytes == interrupt)
        );

        manager
            .with_manual_input("terminal-1", "agent-1", false, || Ok(()))
            .unwrap();
        assert!(manager
            .write(
                &sessions,
                "terminal-1",
                command.into(),
                TerminalInputSource::User,
            )
            .unwrap_err()
            .starts_with("TERMINAL_INPUT_BLOCKED_BY_AGENT:"));
        manager
            .acquire("terminal-1", "agent-1", "task-1", "verify", None)
            .unwrap();
    }

    #[test]
    fn takeover_restores_user_input_and_fences_late_agent_input_until_turn_end() {
        let manager = disabled_broker_manager();
        let (sessions, receiver) = sessions();
        manager.begin_turn("terminal-1", "agent-1").unwrap();
        acquire(&manager);

        assert!(manager
            .release_after_takeover("terminal-1", "agent-1", "task-1", "operation-1")
            .unwrap());
        manager
            .write(
                &sessions,
                "terminal-1",
                "user-after-takeover".into(),
                TerminalInputSource::User,
            )
            .unwrap();
        assert!(manager
            .write(
                &sessions,
                "terminal-1",
                "late-agent-input".into(),
                TerminalInputSource::Agent {
                    agent_session_id: "agent-1",
                    task_id: "task-1",
                    operation_id: "operation-1",
                },
            )
            .unwrap_err()
            .starts_with("TERMINAL_LEASE_NOT_FOUND:"));
        assert!(manager
            .acquire("terminal-1", "agent-1", "task-1", "operation-2", None)
            .unwrap_err()
            .starts_with("TERMINAL_LEASE_TAKEN_OVER:"));
        assert!(matches!(
            receiver.recv().unwrap(),
            SessionCommand::Write(data) if data == "user-after-takeover"
        ));

        manager.release_turn("agent-1").unwrap();
        manager.begin_turn("terminal-1", "agent-1").unwrap();
        manager
            .acquire("terminal-1", "agent-1", "task-1", "operation-2", None)
            .unwrap();
    }

    #[test]
    fn takeover_clears_turn_guard_and_records_fence_even_after_lease_already_released() {
        let manager = disabled_broker_manager();
        let (sessions, receiver) = sessions();
        manager.begin_turn("terminal-1", "agent-1").unwrap();
        acquire(&manager);

        // Simulate execution thread racing ahead and releasing the lease before takeover()
        // runs release_after_takeover().
        assert!(manager
            .release(
                "terminal-1",
                "agent-1",
                "task-1",
                "operation-1",
                TerminalLeaseReleaseReason::Completed,
            )
            .unwrap());

        assert!(manager
            .release_after_takeover("terminal-1", "agent-1", "task-1", "operation-1")
            .unwrap());

        manager
            .write(
                &sessions,
                "terminal-1",
                "user-unlocked".into(),
                TerminalInputSource::User,
            )
            .unwrap();
        assert!(matches!(
            receiver.recv().unwrap(),
            SessionCommand::Write(data) if data == "user-unlocked"
        ));
        assert!(manager
            .acquire("terminal-1", "agent-1", "task-1", "operation-2", None)
            .unwrap_err()
            .starts_with("TERMINAL_LEASE_TAKEN_OVER:"));
    }

    #[test]
    fn command_presentation_publishes_source_only_for_visible_commands() {
        let manager = disabled_broker_manager();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        manager
            .set_publisher(Arc::new(move |event| {
                captured.lock().unwrap().push(event.clone());
            }))
            .unwrap();
        manager
            .acquire_command(
                "terminal-1",
                "agent-1",
                "task-1",
                "command-1",
                Some("pwd"),
                Some("pwd"),
            )
            .unwrap();
        let command = serde_json::to_value(&events.lock().unwrap()[0]).unwrap();
        assert_eq!(command["commandExecution"], true);
        assert_eq!(command["commandDisplay"], "pwd");
        assert_eq!(command["commandSubmission"], "pwd");
        manager
            .release(
                "terminal-1",
                "agent-1",
                "task-1",
                "command-1",
                TerminalLeaseReleaseReason::Completed,
            )
            .unwrap();
        manager
            .acquire_command("terminal-1", "agent-1", "task-1", "control-1", None, None)
            .unwrap();
        let control = serde_json::to_value(events.lock().unwrap().last().unwrap()).unwrap();
        assert_eq!(control["commandExecution"], false);
        assert!(control.get("commandDisplay").is_none());
        assert!(control.get("commandSubmission").is_none());
        manager
            .release(
                "terminal-1",
                "agent-1",
                "task-1",
                "control-1",
                TerminalLeaseReleaseReason::Completed,
            )
            .unwrap();
        manager
            .acquire("terminal-1", "agent-1", "task-1", "interaction-1", None)
            .unwrap();
        let interaction = serde_json::to_value(events.lock().unwrap().last().unwrap()).unwrap();
        assert!(interaction.get("commandExecution").is_none());
        assert!(interaction.get("commandDisplay").is_none());
    }

    #[test]
    fn events_preserve_operation_identity_and_first_release_reason() {
        let manager = disabled_broker_manager();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        manager
            .set_publisher(Arc::new(move |event| {
                captured.lock().unwrap().push(event.clone());
            }))
            .unwrap();
        acquire(&manager);
        manager
            .release_terminal("terminal-1", TerminalLeaseReleaseReason::Shutdown)
            .unwrap();
        manager
            .release_terminal("terminal-1", TerminalLeaseReleaseReason::Cancelled)
            .unwrap();
        let events = events.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].state, TerminalLeaseEventState::Acquired);
        assert_eq!(events[1].state, TerminalLeaseEventState::Released);
        assert_eq!(events[1].reason, Some(TerminalLeaseReleaseReason::Shutdown));
        assert_eq!(events[1].operation_id, "operation-1");
        assert_eq!(
            serde_json::to_value(&events[1]).unwrap(),
            serde_json::json!({
                "sessionId": "terminal-1",
                "agentSessionId": "agent-1",
                "taskId": "task-1",
                "operationId": "operation-1",
                "acquiredAtUnixMs": events[1].acquired_at_unix_ms,
                "state": "released",
                "reason": "shutdown"
            })
        );
    }

    #[test]
    fn frontend_ready_gate_accepts_only_clean_connected_state() {
        let manager = disabled_broker_manager();
        acquire(&manager);
        assert!(manager
            .acknowledge_frontend_ready(
                "terminal-1",
                "agent-1",
                "operation-1",
                true,
                true,
                false,
                false,
                false,
            )
            .unwrap());
        manager
            .wait_frontend_ready(
                "terminal-1",
                "agent-1",
                "task-1",
                "operation-1",
                Duration::ZERO,
            )
            .unwrap();
    }

    #[test]
    fn frontend_ready_gate_rejects_pending_input_and_times_out_boundedly() {
        let manager = disabled_broker_manager();
        acquire(&manager);
        manager
            .acknowledge_frontend_ready(
                "terminal-1",
                "agent-1",
                "operation-1",
                true,
                true,
                true,
                false,
                false,
            )
            .unwrap();
        assert!(manager
            .wait_frontend_ready(
                "terminal-1",
                "agent-1",
                "task-1",
                "operation-1",
                Duration::ZERO,
            )
            .unwrap_err()
            .starts_with("TERMINAL_FRONTEND_PENDING_INPUT:"));
        manager
            .release_terminal("terminal-1", TerminalLeaseReleaseReason::Failed)
            .unwrap();

        acquire(&manager);
        assert!(manager
            .wait_frontend_ready(
                "terminal-1",
                "agent-1",
                "task-1",
                "operation-1",
                Duration::ZERO,
            )
            .unwrap_err()
            .starts_with("TERMINAL_FRONTEND_READY_TIMEOUT:"));
    }

    #[test]
    fn runtime_restart_has_no_stale_in_memory_lease_or_input_block() {
        let before_restart = disabled_broker_manager();
        acquire(&before_restart);
        assert!(before_restart.lease("terminal-1").is_some());
        drop(before_restart);

        let after_restart = disabled_broker_manager();
        let (sessions, receiver) = sessions();
        assert!(after_restart.lease("terminal-1").is_none());
        after_restart
            .write(
                &sessions,
                "terminal-1",
                "user-after-restart".into(),
                TerminalInputSource::User,
            )
            .unwrap();
        assert!(matches!(
            receiver.recv().unwrap(),
            SessionCommand::Write(data) if data == "user-after-restart"
        ));
    }

    #[test]
    fn terminal_writes_share_the_enabled_broker_admission_path() {
        let broker = TerminalSessionBroker::enabled_for_test(8, 1024, 64);
        broker
            .attach_transport(
                "terminal-1",
                None,
                TerminalTransportKind::LocalPty,
                TerminalGeometry::new(80, 24),
            )
            .unwrap();
        let manager = TerminalLeaseManager::new(broker.clone());
        let (sessions, receiver) = sessions();

        manager
            .write(
                &sessions,
                "terminal-1",
                "user".into(),
                TerminalInputSource::User,
            )
            .unwrap();
        manager
            .acquire("terminal-1", "agent-1", "task-1", "operation-1", None)
            .unwrap();
        let mut submission_attempted = false;
        assert!(manager
            .write_executable(
                &sessions,
                "terminal-1",
                "rejected".into(),
                TerminalInputSource::Agent {
                    agent_session_id: "agent-1",
                    task_id: "task-1",
                    operation_id: "wrong-operation",
                },
                &mut submission_attempted,
                || manager
                    .validate_control_owner("terminal-1", "agent-1", "wrong-operation")
                    .map(|_| ()),
            )
            .is_err());
        assert!(
            !submission_attempted,
            "lease rejection must not imply transport submission"
        );
        assert!(
            manager
                .write_executable(
                    &sessions,
                    "terminal-1",
                    "agent".into(),
                    TerminalInputSource::Agent {
                        agent_session_id: "agent-1",
                        task_id: "task-1",
                        operation_id: "operation-1",
                    },
                    &mut submission_attempted,
                    || manager
                        .validate_control_owner("terminal-1", "agent-1", "operation-1")
                        .map(|_| ()),
                )
                .is_err(),
            "an executable write requires a registered command and durable intent"
        );
        assert!(!submission_attempted);
        manager
            .write(
                &sessions,
                "terminal-1",
                "agent".into(),
                TerminalInputSource::Agent {
                    agent_session_id: "agent-1",
                    task_id: "task-1",
                    operation_id: "operation-1",
                },
            )
            .unwrap();
        manager
            .write(
                &sessions,
                "terminal-1",
                "\u{3}".into(),
                TerminalInputSource::System {
                    operation_id: Some("operation-1"),
                },
            )
            .unwrap();

        let writes = receiver
            .try_iter()
            .filter_map(|command| match command {
                SessionCommand::Write(data) => Some(data),
                SessionCommand::WriteBytes(_)
                | SessionCommand::NativeControl(_)
                | SessionCommand::Resize { .. }
                | SessionCommand::StartupReady
                | SessionCommand::Close => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(writes, vec!["user", "agent", "\u{3}"]);
        assert_eq!(
            broker
                .snapshot(Some("terminal-1"))
                .unwrap()
                .session
                .unwrap()
                .next_input_sequence,
            4
        );
        assert!(manager
            .release(
                "terminal-1",
                "agent-1",
                "task-1",
                "operation-1",
                TerminalLeaseReleaseReason::Completed,
            )
            .unwrap());
    }

    #[test]
    fn delegated_subagent_can_release_for_foreground_handoff() {
        let broker = TerminalSessionBroker::phase5_enabled_for_test(1024);
        broker
            .attach_transport(
                "terminal-1",
                None,
                TerminalTransportKind::LocalPty,
                TerminalGeometry::new(80, 24),
            )
            .unwrap();
        broker
            .register_integration_channel(
                "terminal-1",
                "integration-terminal-1",
                crate::terminal_integration::TerminalShellKind::Bash,
            )
            .unwrap();
        for event in [
            crate::terminal_integration::TerminalIntegrationControlEvent::Ready {
                shell: crate::terminal_integration::TerminalShellKind::Bash,
            },
            crate::terminal_integration::TerminalIntegrationControlEvent::PromptStart {
                cwd: "/tmp".into(),
            },
            crate::terminal_integration::TerminalIntegrationControlEvent::PromptEnd,
        ] {
            broker
                .accept_integration_event("terminal-1", "integration-terminal-1", event)
                .unwrap();
        }
        let manager = TerminalLeaseManager::new(broker.clone());

        manager.begin_turn("terminal-1", "parent-agent").unwrap();
        manager
            .begin_delegated_turn("terminal-1", "child-agent", &["parent-agent".to_string()])
            .unwrap();
        manager
            .acquire_with_presentation(
                "terminal-1",
                "child-agent",
                "child-task",
                "op-child",
                None,
                None,
                None,
                false,
            )
            .unwrap();
        let operation = broker
            .begin_command("terminal-1", "op-child", "vim test.txt")
            .unwrap();
        broker
            .accept_integration_event(
                "terminal-1",
                "integration-terminal-1",
                crate::terminal_integration::TerminalIntegrationControlEvent::CommandStart {
                    command_line: "vim test.txt".into(),
                    cwd: "/tmp".into(),
                },
            )
            .unwrap();
        let handed = manager.release_for_foreground_handoff(
            "terminal-1",
            "child-agent",
            "child-task",
            "op-child",
            &operation,
        );
        assert!(
            handed.is_ok(),
            "delegated subagent should pass turn-guard admission: {handed:?}"
        );
        let rejected = manager.release_for_foreground_handoff(
            "terminal-1",
            "unrelated-agent",
            "child-task",
            "op-child",
            &operation,
        );
        assert_eq!(
            rejected.unwrap_err(),
            TerminalLeaseError::OwnerMismatch.to_string()
        );
        manager
            .release(
                "terminal-1",
                "child-agent",
                "child-task",
                "op-child",
                TerminalLeaseReleaseReason::Completed,
            )
            .unwrap();
        manager.release_turn("child-agent").unwrap();
        manager.release_turn("parent-agent").unwrap();
    }
