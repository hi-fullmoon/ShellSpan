    use super::*;
    // Wire encoding belongs only to the ordinary-shell integration fixture.
    // Agent execution has no quoted-insert or legacy transport implementation.
    const POWERSHELL_EDITOR_BATCH_BYTES: usize = 8192;
    // Readline/ZLE quoted-insert consumes exactly the following character. These
    // owned key bindings are installed and advertised at each primary prompt.
    // Neither a newline nor a Tab can invoke accept-line or completion here, and
    // bracketed-paste state has no bearing on this native editor operation.
    #[cfg(test)]
    fn native_editor_input(command: &str) -> String {
        let mut input = String::with_capacity(command.len());
        for character in command.chars() {
            match character {
                '\n' => input.push_str("\u{18}n"),
                '\t' => input.push_str("\u{18}t"),
                '\r' => input.push_str("\u{18}r"),
                _ => input.push(character),
            }
        }
        input
    }

    #[cfg(test)]
    fn native_editor_input_for_shell(command: &str, shell: TerminalShellKind) -> String {
        if !matches!(shell, TerminalShellKind::Bash | TerminalShellKind::Zsh) {
            return native_editor_input(command);
        }
        let mut input = String::with_capacity(command.len().saturating_mul(3));
        for character in command.chars() {
            match character {
                '\n' => input.push_str("\u{18}n"),
                '\t' => input.push_str("\u{18}t"),
                '\r' => input.push_str("\u{18}r"),
                _ => {
                    input.push_str("\u{18}\u{16}");
                    input.push(character);
                }
            }
        }
        input
    }

    // A bounded wire chunk is followed by an editor-owned checkpoint widget. The
    // next chunk is sent only after its exact whole-buffer acknowledgement. This
    // provides real backpressure even where a PTY write succeeds while its input
    // line discipline would otherwise overflow during asynchronous redisplay.
    #[cfg(test)]
    fn native_editor_chunks(command: &str, shell: TerminalShellKind) -> Vec<(String, String)> {
        if matches!(shell, TerminalShellKind::Zsh | TerminalShellKind::Bash) {
            use std::fmt::Write;
            let mut encoded = String::with_capacity(command.len() * 4);
            if shell == TerminalShellKind::Bash {
                if let Some(source) = crate::terminal_integration::bash_native_eval_source(command)
                {
                    for byte in source.as_bytes() {
                        write!(encoded, "\\x{byte:02x}")
                            .expect("writing original source into a String");
                    }
                }
            }
            for byte in command.as_bytes() {
                write!(encoded, "\\x{byte:02x}").expect("writing source bytes into a String");
            }
            return vec![(encoded, command.to_string())];
        }
        if matches!(
            shell,
            TerminalShellKind::WindowsPowerShell | TerminalShellKind::PowerShell7
        ) {
            use base64::Engine;
            let mut chunks = Vec::new();
            let mut data = String::new();
            let mut prefix = String::new();
            for character in command.chars() {
                if !data.is_empty()
                    && data.len() + character.len_utf8() > POWERSHELL_EDITOR_BATCH_BYTES
                {
                    chunks.push((
                        format!(
                            "{}\u{18}\u{6}",
                            base64::engine::general_purpose::STANDARD.encode(data.as_bytes())
                        ),
                        prefix.clone(),
                    ));
                    data.clear();
                }
                data.push(character);
                prefix.push(character);
            }
            if !data.is_empty() {
                chunks.push((
                    format!(
                        "{}\u{18}\u{6}",
                        base64::engine::general_purpose::STANDARD.encode(data.as_bytes())
                    ),
                    prefix,
                ));
            }
            return chunks;
        }
        let mut chunks = Vec::new();
        let mut wire = String::new();
        let mut prefix = String::new();
        for character in command.chars() {
            let encoded = native_editor_input_for_shell(&character.to_string(), shell);
            if !wire.is_empty() && wire.len() + encoded.len() > 512 {
                wire.push_str("\u{18}\u{1}");
                chunks.push((std::mem::take(&mut wire), prefix.clone()));
            }
            wire.push_str(&encoded);
            prefix.push(character);
        }
        if !wire.is_empty() {
            wire.push_str("\u{18}\u{1}");
            chunks.push((wire, prefix));
        }
        chunks
    }

    mod terminal_recovery_tests {
        include!("session_terminal_recovery.rs");
    }

    mod vim_bridge_tests {
        include!("session_vim_bridge.rs");
    }

    #[test]
    fn initial_directory_input_quotes_paths_and_restores_echo() {
        assert_eq!(
            initial_directory_input(Some("/srv/O'Brien; data"))
                .unwrap()
                .unwrap(),
            "stty echo; cd -- '/srv/O'\"'\"'Brien; data'\r"
        );
        assert_eq!(initial_directory_input(None).unwrap(), None);
        for path in [
            "",
            "/tmp\nwhoami",
            "/tmp\rwhoami",
            "/tmp\0whoami",
            "/tmp\twhoami",
            "/tmp\u{3}whoami",
            "/tmp\u{1b}whoami",
            "/tmp\u{7f}whoami",
        ] {
            assert!(initial_directory_input(Some(path)).is_err());
        }
    }

    fn verify_initial_directory_over_ssh(
        username: &str,
        integrated: bool,
        without_sftp: bool,
        missing_directory: bool,
    ) {
        let mut connection = crate::execution::fixture::isolated_ssh_connection();
        connection.username = username.into();
        if without_sftp {
            connection.port = std::env::var("SHELLSPAN_E2E_SSH_NO_SFTP_PORT")
                .unwrap()
                .parse()
                .unwrap();
        }
        let (_known_hosts, known_hosts_path) =
            crate::connection::trusted_known_hosts_fixture(&connection.host, connection.port);
        let session = crate::connection::open_authenticated_session(
            crate::connection::connect_tcp_stream(&connection.host, connection.port).unwrap(),
            username,
            connection.auth_method,
            connection.password.as_deref(),
            None,
            None,
            &connection.host,
            connection.port,
            Some(&known_hosts_path),
        )
        .unwrap();
        session.set_timeout(3_000);
        let directory = format!("/tmp/shellspan-directory-{}-O'Brien; data", Uuid::new_v4());
        if !missing_directory {
            let mut setup = session.channel_session().unwrap();
            setup
                .exec(&format!("mkdir -- {}", quote_remote_posix(&directory)))
                .unwrap();
            setup.read_to_end(&mut Vec::new()).unwrap();
            setup.wait_close().unwrap();
            assert_eq!(setup.exit_status().unwrap(), 0);
        }
        let integration = if integrated {
            Some(RemoteSshShellIntegration::prepare(&session, username).unwrap())
        } else {
            if without_sftp {
                assert!(RemoteSshShellIntegration::prepare(&session, username).is_err());
            }
            None
        };
        let mut channel = session.channel_session().unwrap();
        channel
            .request_pty(
                "xterm-256color",
                initial_directory_pty_modes(Some(&directory)),
                Some((180, 30, 0, 0)),
            )
            .unwrap();
        channel.handle_extended_data(ExtendedData::Merge).unwrap();
        if let Some(integration) = integration.as_ref() {
            integration.start_shell(&mut channel, None).unwrap();
        } else {
            channel.shell().unwrap();
        }
        channel
            .write_all(
                initial_directory_input(Some(&directory))
                    .unwrap()
                    .unwrap()
                    .as_bytes(),
            )
            .unwrap();
        channel
            .write_all(b"printf '__directory_result__%s|%s__\\n' \"$PWD\" \"${SHELLSPAN_ZSHENV_COUNT:-0}\"; stty -a; exit\r")
            .unwrap();
        session.set_blocking(false);
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut output = Vec::new();
        let mut buffer = [0_u8; 4096];
        while Instant::now() < deadline && !channel.eof() {
            match channel.read(&mut buffer) {
                Ok(read) if read > 0 => output.extend_from_slice(&buffer[..read]),
                Ok(_) => thread::sleep(Duration::from_millis(5)),
                Err(error) if is_retryable_channel_error_kind(error.kind()) => {
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("initial directory SSH output failed: {error}"),
            }
        }
        let exited = channel.eof();
        session.set_blocking(true);
        if let Some(integration) = integration {
            integration.close(&session);
        }
        let _ = channel.close();
        if !missing_directory {
            let mut cleanup = session.channel_session().unwrap();
            cleanup
                .exec(&format!("rmdir -- {}", quote_remote_posix(&directory)))
                .unwrap();
            cleanup.read_to_end(&mut Vec::new()).unwrap();
            cleanup.wait_close().unwrap();
            assert_eq!(cleanup.exit_status().unwrap(), 0);
        }
        let display = String::from_utf8_lossy(&output);
        assert!(exited, "initial directory SSH shell timed out: {display}");
        let expected_directory = if missing_directory {
            if username == "shellspan" {
                "/home/shellspan"
            } else {
                "/home/shellspan-zsh"
            }
        } else {
            &directory
        };
        let expected_count = if username == "shellspan-zsh" { 1 } else { 0 };
        assert!(
            display.contains(&format!(
                "__directory_result__{expected_directory}|{expected_count}__"
            )),
            "directory or initialization changed: {display}"
        );
        assert!(
            display.matches("stty echo; cd -- ").count() <= 1,
            "initial directory input was echoed twice: {display}"
        );
        assert!(
            !display.contains("-echo "),
            "terminal echo stayed disabled: {display}"
        );
        if missing_directory {
            assert!(
                display.to_lowercase().contains("no such file or directory"),
                "missing directory error hidden: {display}"
            );
        }
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn initial_directory_ssh_integrated_shell_runs_after_login_scripts() {
        for username in ["shellspan", "shellspan-zsh"] {
            verify_initial_directory_over_ssh(username, true, false, false);
            verify_initial_directory_over_ssh(username, true, false, true);
        }
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn initial_directory_ssh_fallback_preserves_single_zshenv_and_echo() {
        for username in ["shellspan", "shellspan-zsh", "shellspan-sh"] {
            verify_initial_directory_over_ssh(username, false, true, false);
        }
        verify_initial_directory_over_ssh("shellspan-zsh", false, true, true);
    }

    #[test]
    fn session_wake_pair_passes_wakeups_and_drains_without_blocking() {
        let (waker, source) = session_wake_pair().expect("wake pair should be creatable");

        source.drain();

        waker.wake();
        waker.wake();
        // Give the loopback byte a moment to arrive, then drain must consume
        // it and return immediately instead of blocking.
        thread::sleep(Duration::from_millis(50));
        source.drain();
    }

    #[test]
    fn ssh_broker_attachment_failure_closes_channel_and_is_visible() {
        let closed = AtomicBool::new(false);
        let result: Result<(), ConnectionError> = with_failure_cleanup(
            &mut (),
            |_| {
                Err(ConnectionError::Other {
                    message: "TERMINAL_BROKER_PREDECESSOR_NOT_FOUND".into(),
                })
            },
            |_| closed.store(true, AtomicOrdering::Relaxed),
        );

        assert!(closed.load(AtomicOrdering::Relaxed));
        assert!(matches!(
            result,
            Err(ConnectionError::Other { message })
                if message == "TERMINAL_BROKER_PREDECESSOR_NOT_FOUND"
        ));
    }

    #[test]
    fn ssh_success_signal_follows_status_and_connection_publication() {
        let events = std::cell::RefCell::new(Vec::new());
        publish_ssh_connection_ready(
            || {
                events.borrow_mut().push("status");
                Ok(())
            },
            || events.borrow_mut().push("connected"),
            || {
                events.borrow_mut().push("signal");
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(*events.borrow(), ["status", "connected", "signal"]);
    }

    #[test]
    fn ssh_status_publication_failure_suppresses_success_signal() {
        let signalled = AtomicBool::new(false);
        assert_eq!(
            publish_ssh_connection_ready(
                || Err("status publication failed".into()),
                || panic!("connection notification must follow status publication"),
                || {
                    signalled.store(true, AtomicOrdering::Relaxed);
                    Ok(())
                },
            )
            .unwrap_err(),
            "status publication failed"
        );
        assert!(!signalled.load(AtomicOrdering::Relaxed));
    }

    #[test]
    fn normalize_keepalive_delay_clamps_zero_to_one_second() {
        assert_eq!(normalize_keepalive_delay(0), Duration::from_secs(1));
        assert_eq!(normalize_keepalive_delay(7), Duration::from_secs(7));
    }

    #[test]
    fn startup_output_waits_for_the_frontend_before_release() {
        assert!(!should_release_startup_output(
            false,
            Duration::from_secs(1),
            SSH_OUTPUT_FLUSH_THRESHOLD_BYTES,
        ));
        assert!(should_release_startup_output(
            true,
            Duration::from_secs(1),
            SSH_OUTPUT_FLUSH_THRESHOLD_BYTES,
        ));
    }

    #[test]
    fn startup_output_gate_has_timeout_and_memory_safety_valves() {
        assert!(should_release_startup_output(
            false,
            SSH_OUTPUT_READY_TIMEOUT + Duration::from_millis(1),
            0,
        ));
        assert!(should_release_startup_output(
            false,
            Duration::ZERO,
            SSH_STARTUP_OUTPUT_BUFFER_LIMIT_BYTES + 1,
        ));
    }

    #[test]
    fn transport_error_classifies_drain_incoming_flow_as_disconnect() {
        let message = format_transport_error(
            "failed to write remote input",
            "Failure while draining incoming flow",
        );

        assert!(message.contains("ssh transport disconnected"));
    }

    #[test]
    fn closed_reason_marks_transport_disconnect_as_retryable() {
        let (reason_kind, retryable) = classify_closed_reason(
            Some("failed to read remote output: ssh transport disconnected"),
            SessionStatus::Error,
        );

        assert_eq!(reason_kind, ClosedReasonKind::TransportDisconnect);
        assert!(retryable);
    }

    #[test]
    fn closed_reason_keeps_remote_exit_non_retryable() {
        let (reason_kind, retryable) =
            classify_closed_reason(Some("remote shell exited"), SessionStatus::Disconnected);

        assert_eq!(reason_kind, ClosedReasonKind::RemoteExit);
        assert!(!retryable);
    }

    #[test]
    fn coalesce_session_commands_merges_adjacent_write_chunks() {
        let commands = vec![
            SessionCommand::Write("a".to_string()),
            SessionCommand::Write("bc".to_string()),
            SessionCommand::Write("123".to_string()),
        ];

        let merged = coalesce_session_commands(commands);

        assert_eq!(merged.len(), 1);
        match &merged[0] {
            SessionCommand::Write(data) => assert_eq!(data, "abc123"),
            _ => panic!("expected a single merged write command"),
        }
    }

    #[test]
    fn coalesce_session_commands_preserves_binary_write_boundaries() {
        let commands = vec![
            SessionCommand::Write("before".to_string()),
            SessionCommand::WriteBytes(vec![0x1b, 0x80, 0xff]),
            SessionCommand::Write("after".to_string()),
        ];

        let merged = coalesce_session_commands(commands);

        assert_eq!(merged.len(), 3);
        assert!(matches!(&merged[0], SessionCommand::Write(data) if data == "before"));
        assert!(matches!(
            &merged[1],
            SessionCommand::WriteBytes(bytes) if bytes == &[0x1b, 0x80, 0xff]
        ));
        assert!(matches!(&merged[2], SessionCommand::Write(data) if data == "after"));
    }

    #[test]
    fn coalesce_session_commands_keeps_only_the_last_adjacent_resize() {
        let commands = vec![
            SessionCommand::Resize { cols: 80, rows: 24 },
            SessionCommand::Resize {
                cols: 100,
                rows: 30,
            },
            SessionCommand::Resize {
                cols: 120,
                rows: 40,
            },
        ];

        let merged = coalesce_session_commands(commands);

        assert_eq!(merged.len(), 1);
        match &merged[0] {
            SessionCommand::Resize { cols, rows } => {
                assert_eq!((cols, rows), (&120, &40));
            }
            _ => panic!("expected a single merged resize command"),
        }
    }

    #[test]
    fn coalesce_session_commands_preserves_resize_write_resize_boundaries() {
        let commands = vec![
            SessionCommand::Write("ab".to_string()),
            SessionCommand::Resize { cols: 80, rows: 24 },
            SessionCommand::Resize {
                cols: 120,
                rows: 40,
            },
            SessionCommand::Write("cd".to_string()),
            SessionCommand::Close,
            SessionCommand::Write("ef".to_string()),
        ];

        let merged = coalesce_session_commands(commands);

        assert_eq!(merged.len(), 5);
        match &merged[0] {
            SessionCommand::Write(data) => assert_eq!(data, "ab"),
            _ => panic!("first command should stay write"),
        }
        match &merged[1] {
            SessionCommand::Resize { cols, rows } => {
                assert_eq!((cols, rows), (&120, &40));
            }
            _ => panic!("adjacent resizes should merge into the latest size"),
        }
        match &merged[2] {
            SessionCommand::Write(data) => assert_eq!(data, "cd"),
            _ => panic!("third command should stay write"),
        }
        match &merged[3] {
            SessionCommand::Close => {}
            _ => panic!("fourth command should stay close"),
        }
        match &merged[4] {
            SessionCommand::Write(data) => assert_eq!(data, "ef"),
            _ => panic!("fifth command should stay write"),
        }
    }

    #[test]
    fn coalesce_session_commands_preserves_the_startup_barrier() {
        let merged = coalesce_session_commands(vec![
            SessionCommand::Resize {
                cols: 100,
                rows: 30,
            },
            SessionCommand::StartupReady,
            SessionCommand::Resize {
                cols: 199,
                rows: 37,
            },
        ]);
        assert_eq!(merged.len(), 3);
        assert!(matches!(
            merged[0],
            SessionCommand::Resize {
                cols: 100,
                rows: 30
            }
        ));
        assert!(matches!(merged[1], SessionCommand::StartupReady));
        assert!(matches!(
            merged[2],
            SessionCommand::Resize {
                cols: 199,
                rows: 37
            }
        ));
    }

    #[test]
    fn retryable_channel_error_kind_includes_wouldblock_and_interrupted() {
        assert!(is_retryable_channel_error_kind(ErrorKind::WouldBlock));
        assert!(is_retryable_channel_error_kind(ErrorKind::Interrupted));
    }

    #[test]
    fn retryable_channel_error_kind_rejects_fatal_kinds() {
        assert!(!is_retryable_channel_error_kind(ErrorKind::ConnectionReset));
        assert!(!is_retryable_channel_error_kind(ErrorKind::BrokenPipe));
    }

    #[test]
    fn remote_login_identity_preserves_home_and_shell_from_passwd() {
        let identity = parse_remote_login_shell_identity(
            "root:x:0:0:root:/root:/bin/sh\nfixture:x:1000:1000::/srv/fixture home:/usr/bin/bash\n",
            "fixture",
        )
        .unwrap();

        assert_eq!(identity.shell, TerminalShellKind::Bash);
        assert_eq!(identity.executable, "/usr/bin/bash");
        assert_eq!(identity.home_directory, "/srv/fixture home");
    }

    #[test]
    fn remote_login_identity_rejects_missing_or_incomplete_accounts() {
        for (contents, username) in [
            ("fixture:x:1000:1000::/home/fixture\n", "fixture"),
            ("other:x:1000:1000::/home/other:/bin/bash\n", "fixture"),
        ] {
            assert!(parse_remote_login_shell_identity(contents, username).is_err());
        }
    }

    #[test]
    fn integrated_remote_shell_commands_preserve_login_and_interactive_flags() {
        assert_eq!(
            remote_integrated_shell_command(
                TerminalShellKind::Bash,
                "/bin/bash",
                "/tmp/.shellspan-terminal-integration-fixture",
            )
            .unwrap(),
            "exec env HOME='/tmp/.shellspan-terminal-integration-fixture' '/bin/bash' -il"
        );
        assert_eq!(
            remote_integrated_shell_command(
                TerminalShellKind::Zsh,
                "/bin/zsh",
                "/tmp/.shellspan-terminal-integration-fixture",
            )
            .unwrap(),
            "exec env ZDOTDIR='/tmp/.shellspan-terminal-integration-fixture' '/bin/zsh' -il"
        );
        assert!(remote_integrated_shell_command(
            TerminalShellKind::Unsupported,
            "/bin/sh",
            "/tmp/.shellspan-terminal-integration-fixture",
        )
        .is_err());
    }

    struct RemoteFixtureTerminal {
        _known_hosts: Option<tempfile::TempDir>,
        socket: std::net::TcpStream,
        username: String,
        session: Session,
        shell_channel: Channel,
        integration: Option<RemoteSshShellIntegration>,
        broker: crate::terminal_broker::TerminalSessionBroker,
        transport_id: String,
        integration_id: String,
        agent_session_id: String,
        display: Vec<u8>,
        tty_recovery: Option<crate::terminal_display_recovery::TtyRecoveryWatcher>,
    }

    impl RemoteFixtureTerminal {
        fn connect(
            username: &str,
            transport_id: &str,
            predecessor: Option<&str>,
            broker: crate::terminal_broker::TerminalSessionBroker,
        ) -> Self {
            Self::connect_with_vim_bridge(username, transport_id, predecessor, broker, false).0
        }

        fn connect_with_vim_bridge(
            username: &str,
            transport_id: &str,
            predecessor: Option<&str>,
            broker: crate::terminal_broker::TerminalSessionBroker,
            vim: bool,
        ) -> (Self, Option<RemoteVimBridge>) {
            let mut connection = crate::execution::fixture::isolated_ssh_connection();
            connection.username = username.to_string();
            let (known_hosts, known_hosts_path) =
                crate::connection::trusted_known_hosts_fixture(&connection.host, connection.port);
            let stream = crate::connection::connect_tcp_stream(&connection.host, connection.port)
                .expect("connect to isolated SSH fixture");
            let socket = stream.try_clone().unwrap();
            let session = crate::connection::open_authenticated_session(
                stream,
                &connection.username,
                connection.auth_method,
                connection.password.as_deref(),
                connection.private_key_data.as_deref(),
                connection.passphrase.as_deref(),
                &connection.host,
                connection.port,
                Some(&known_hosts_path),
            )
            .expect("authenticate to isolated SSH fixture");
            let bridge =
                vim.then(|| RemoteVimBridge::prepare(&session).expect("start SSH editor relay"));
            let fixture = Self::from_session_with_editor(
                Some(known_hosts),
                socket,
                session,
                username,
                transport_id,
                predecessor,
                broker,
                bridge.as_ref().map(RemoteVimBridge::source_path).as_deref(),
            );
            (fixture, bridge)
        }

        fn from_session(
            known_hosts: Option<tempfile::TempDir>,
            socket: std::net::TcpStream,
            session: Session,
            username: &str,
            transport_id: &str,
            predecessor: Option<&str>,
            broker: crate::terminal_broker::TerminalSessionBroker,
        ) -> Self {
            Self::from_session_with_editor(
                known_hosts,
                socket,
                session,
                username,
                transport_id,
                predecessor,
                broker,
                None,
            )
        }

        fn from_session_with_editor(
            known_hosts: Option<tempfile::TempDir>,
            socket: std::net::TcpStream,
            session: Session,
            username: &str,
            transport_id: &str,
            predecessor: Option<&str>,
            broker: crate::terminal_broker::TerminalSessionBroker,
            vim_source: Option<&str>,
        ) -> Self {
            use crate::terminal_broker::TerminalGeometry;
            let integration = RemoteSshShellIntegration::prepare(&session, username)
                .expect("prepare remote integration before interactive-shell startup");
            let integration_id = integration.integration_id.clone();
            let mut shell_channel = session.channel_session().expect("open SSH PTY channel");
            shell_channel
                .request_pty("xterm-256color", None, Some((100, 30, 0, 0)))
                .expect("request SSH PTY");
            shell_channel
                .handle_extended_data(ExtendedData::Merge)
                .expect("merge SSH PTY stderr");
            integration
                .start_shell(
                    &mut shell_channel,
                    vim_source.map(|source_path| {
                        crate::terminal_vim_bridge::VimBridgeShellConfig {
                            source_path,
                            auto_attach: false,
                        }
                    }),
                )
                .expect("start integrated interactive SSH shell");
            broker
                .attach_transport(
                    transport_id,
                    predecessor,
                    crate::terminal_broker::TerminalTransportKind::SshPty,
                    TerminalGeometry::new(100, 30),
                )
                .expect("attach ordinary SSH PTY");
            broker
                .mark_output_ready(transport_id)
                .expect("mark fixture display ready");
            broker
                .register_integration_channel(transport_id, &integration_id, integration.shell)
                .expect("register isolated remote control channel");
            session.set_blocking(false);
            let tty_recovery = (integration.shell == TerminalShellKind::Zsh).then(|| {
                crate::terminal_display_recovery::TtyRecoveryWatcher::new(Path::new(
                    &integration.remote_root,
                ))
            });
            let mut fixture = Self {
                _known_hosts: known_hosts,
                socket,
                username: username.into(),
                session,
                shell_channel,
                integration: Some(integration),
                broker,
                transport_id: transport_id.into(),
                integration_id,
                agent_session_id: "fixture-agent-session".into(),
                display: Vec::new(),
                tty_recovery,
            };
            fixture.pump_until(Duration::from_secs(8), |snapshot| {
                snapshot.integration_state
                    == crate::terminal_broker::TerminalIntegrationState::Ready
                    && snapshot.prompt_ready
            });
            fixture
        }

        fn connect_user_owned(
            username: &str,
            transport_id: &str,
            broker: crate::terminal_broker::TerminalSessionBroker,
        ) -> Self {
            Self::connect(username, transport_id, None, broker)
        }

        fn pump_once(&mut self) -> bool {
            self.pump_once_with_control(|_| {})
        }

        fn pump_once_with_control(
            &mut self,
            mut observe: impl FnMut(&crate::terminal_integration::TerminalIntegrationControlEvent),
        ) -> bool {
            let mut progress = false;
            let mut output = [0_u8; 8192];
            loop {
                match self.shell_channel.read(&mut output) {
                    Ok(0) => break,
                    Ok(read) => {
                        progress = true;
                        if let Some(recovery) = self.tty_recovery.as_mut() {
                            if let Some(frame) = recovery.observe_ssh(&output[..read]) {
                                let integration = self.integration.as_mut().unwrap();
                                write_all_nonblocking(
                                    &self.session,
                                    &mut integration.control,
                                    &frame,
                                )
                                .expect("deliver tty recovery over the existing SSH channel");
                            }
                        }
                        self.display.extend_from_slice(&output[..read]);
                        self.broker
                            .observe_raw_output(&self.transport_id, &output[..read])
                            .expect("broker accepts exact SSH PTY bytes");
                    }
                    Err(error) if is_retryable_channel_error_kind(error.kind()) => break,
                    Err(error) => panic!("SSH PTY output failed: {error}"),
                }
            }
            if let Some(integration) = self.integration.as_mut() {
                let mut control = [0_u8; 8192];
                loop {
                    match integration.control.read(&mut control) {
                        Ok(0) => break,
                        Ok(read) => {
                            progress = true;
                            for event in integration
                                .decoder
                                .push(&control[..read])
                                .expect("decode isolated SSH control bytes")
                            {
                                observe(&event);
                                if let Err(error) = self.broker.accept_integration_event(
                                    &self.transport_id,
                                    &self.integration_id,
                                    event.clone(),
                                ) {
                                    panic!(
                                        "accept generation-bound remote lifecycle event {event:?}: {error}; snapshot={:?}",
                                        self.broker.snapshot(Some(&self.transport_id)).unwrap().session
                                    );
                                }
                            }
                        }
                        Err(error) if is_retryable_channel_error_kind(error.kind()) => break,
                        Err(error) => panic!("SSH control channel failed: {error}"),
                    }
                }
            }
            progress
        }

        fn pump_until(
            &mut self,
            timeout: Duration,
            ready: impl Fn(&crate::terminal_broker::TerminalBrokerSessionSnapshot) -> bool,
        ) {
            let deadline = Instant::now() + timeout;
            loop {
                self.pump_once();
                let snapshot = self
                    .broker
                    .snapshot(Some(&self.transport_id))
                    .expect("snapshot remote fixture")
                    .session
                    .expect("remote fixture stays attached");
                if ready(&snapshot) {
                    return;
                }
                assert!(
                    Instant::now() < deadline,
                    "remote fixture condition timed out: {snapshot:?}"
                );
                thread::sleep(Duration::from_millis(5));
            }
        }

        fn begin(
            &mut self,
            operation_id: &str,
            command: &str,
        ) -> Arc<crate::terminal_broker::TerminalCommandOperation> {
            self.begin_with_submit(operation_id, command, true)
        }

        fn begin_with_submit(
            &mut self,
            operation_id: &str,
            command: &str,
            submit: bool,
        ) -> Arc<crate::terminal_broker::TerminalCommandOperation> {
            self.begin_with_submission(operation_id, command, submit, None)
        }

        fn begin_with_submission(
            &mut self,
            operation_id: &str,
            command: &str,
            submit: bool,
            job_submission: Option<&str>,
        ) -> Arc<crate::terminal_broker::TerminalCommandOperation> {
            use crate::terminal_broker::{TerminalBrokerInputSource, TerminalInputKind};

            let native_input = job_submission.is_some()
                || command.len() > 512
                || command.contains(['\n', '\r', '\t']);
            let submission = if let Some(line) = job_submission {
                Some(line.to_string())
            } else if native_input
                && self.broker.command_shell(&self.transport_id).unwrap() == TerminalShellKind::Bash
            {
                Some(crate::terminal_integration::bash_native_submission(command).unwrap())
            } else {
                None
            };

            // The command result can precede the next real SSH prompt,
            // especially after an interrupt. Keep pumping both channels
            // before asking the broker to admit the next operation.
            self.pump_until(Duration::from_secs(5), |snapshot| {
                snapshot.prompt_ready && snapshot.input_observation.active_command.is_none()
            });
            self.broker
                .acquire_agent_lease(
                    &self.transport_id,
                    &self.agent_session_id,
                    "fixture-task",
                    operation_id,
                )
                .expect("acquire remote Agent lease")
                .expect("broker enabled");
            let operation =
                self.broker
                    .begin_command_with_submission(
                        &self.transport_id,
                        operation_id,
                        command,
                        submission.as_deref(),
                    )
                    .unwrap_or_else(|error| {
                        panic!(
                        "register remote command {command:?} before input: {error}; snapshot={:?}",
                        self.broker.snapshot(Some(&self.transport_id)).unwrap().session
                    )
                    });
            let chunks = if native_input {
                assert!(self
                    .broker
                    .native_input_enabled(&self.transport_id)
                    .unwrap());
                native_editor_chunks(
                    submission.as_deref().unwrap_or(command),
                    self.broker.command_shell(&self.transport_id).unwrap(),
                )
            } else {
                vec![(command.to_string(), String::new())]
            };
            let broker = self.broker.clone();
            let transport_id = self.transport_id.clone();
            if native_input {
                operation.expect_native_checkpoint("").unwrap();
                let shell_channel = &mut self.shell_channel;
                broker
                    .admit_terminal_input(
                        &transport_id,
                        TerminalBrokerInputSource::Agent {
                            agent_session_id: self.agent_session_id.clone(),
                            task_id: "fixture-task".into(),
                            operation_id: operation_id.into(),
                        },
                        TerminalInputKind::Text,
                        b"\x18\x01",
                        || write_all_nonblocking(&self.session, shell_channel, b"\x18\x01"),
                    )
                    .unwrap();
                self.pump_until(Duration::from_secs(3), |_| {
                    operation.wait_native_checkpoint(Duration::ZERO).unwrap()
                });
            }
            for (input, prefix) in chunks {
                if native_input {
                    operation.expect_native_checkpoint(&prefix).unwrap();
                }
                let shell_channel = &mut self.shell_channel;
                broker
                    .admit_terminal_input(
                        &transport_id,
                        TerminalBrokerInputSource::Agent {
                            agent_session_id: self.agent_session_id.clone(),
                            task_id: "fixture-task".into(),
                            operation_id: operation_id.into(),
                        },
                        TerminalInputKind::Text,
                        input.as_bytes(),
                        || write_all_nonblocking(&self.session, shell_channel, input.as_bytes()),
                    )
                    .expect("write exact remote command through broker input admission");
                if native_input {
                    self.pump_until(Duration::from_secs(3), |_| {
                        operation.wait_native_checkpoint(Duration::ZERO).unwrap()
                    });
                }
            }
            let shell_channel = &mut self.shell_channel;
            if submit {
                let accept = if native_input { "\u{18}\u{5}" } else { "\n" };
                broker
                    .admit_terminal_input(
                        &transport_id,
                        TerminalBrokerInputSource::Agent {
                            agent_session_id: self.agent_session_id.clone(),
                            task_id: "fixture-task".into(),
                            operation_id: operation_id.into(),
                        },
                        TerminalInputKind::Text,
                        accept.as_bytes(),
                        || write_all_nonblocking(&self.session, shell_channel, accept.as_bytes()),
                    )
                    .unwrap();
            }
            operation
        }

        fn execute(
            &mut self,
            operation_id: &str,
            command: &str,
        ) -> crate::terminal_broker::TerminalCommandSnapshot {
            self.execute_submission(operation_id, command, None)
        }

        fn execute_submission(
            &mut self,
            operation_id: &str,
            command: &str,
            submitted: Option<&str>,
        ) -> crate::terminal_broker::TerminalCommandSnapshot {
            let operation = self.begin_with_submission(operation_id, command, true, submitted);
            self.finish_command(operation_id, &operation)
        }

        fn finish_command(
            &mut self,
            operation_id: &str,
            operation: &crate::terminal_broker::TerminalCommandOperation,
        ) -> crate::terminal_broker::TerminalCommandSnapshot {
            self.pump_until(Duration::from_secs(8), |_| {
                operation
                    .snapshot()
                    .expect("snapshot operation")
                    .state
                    .is_terminal()
            });
            let drain_deadline = Instant::now() + Duration::from_millis(50);
            while Instant::now() < drain_deadline {
                self.pump_once();
                thread::sleep(Duration::from_millis(2));
            }
            let snapshot = operation.snapshot().expect("snapshot completed command");
            self.broker
                .retire_command(&self.transport_id, &snapshot.command_id)
                .expect("retire remote command");
            self.broker
                .release_agent_lease(
                    &self.transport_id,
                    &self.agent_session_id,
                    "fixture-task",
                    operation_id,
                )
                .expect("release remote Agent lease");
            snapshot
        }

        fn execute_user_command(&mut self, command: &str) -> String {
            let display_start = self.display.len();
            let event_sequence = self
                .broker
                .snapshot(Some(&self.transport_id))
                .unwrap()
                .session
                .unwrap()
                .integration_event_sequence;
            let input = format!("{command}\n");
            write_all_nonblocking(&self.session, &mut self.shell_channel, input.as_bytes())
                .expect("write user command to ordinary SSH PTY");
            self.pump_until(Duration::from_secs(8), |snapshot| {
                snapshot.prompt_ready && snapshot.integration_event_sequence > event_sequence
            });
            let drain_deadline = Instant::now() + Duration::from_millis(50);
            while Instant::now() < drain_deadline {
                self.pump_once();
                thread::sleep(Duration::from_millis(2));
            }
            String::from_utf8_lossy(&self.display[display_start..]).into_owned()
        }

        fn interrupt(
            &mut self,
            operation: &Arc<crate::terminal_broker::TerminalCommandOperation>,
            requested: crate::terminal_broker::TerminalCommandRequestedSettlement,
        ) -> crate::terminal_broker::TerminalCommandSnapshot {
            use crate::terminal_broker::{TerminalBrokerInputSource, TerminalInputKind};

            let operation_id = operation.snapshot().unwrap().operation_id;
            self.pump_until(Duration::from_secs(5), |_| {
                operation.snapshot().unwrap().state
                    == crate::terminal_broker::TerminalCommandState::Running
            });
            operation.request_settlement(requested).unwrap();
            let broker = self.broker.clone();
            let transport_id = self.transport_id.clone();
            let shell_channel = &mut self.shell_channel;
            broker
                .admit_terminal_input(
                    &transport_id,
                    TerminalBrokerInputSource::System {
                        operation_id: operation_id.clone(),
                    },
                    TerminalInputKind::Interrupt,
                    b"\x03",
                    || write_all_nonblocking(&self.session, shell_channel, b"\x03"),
                )
                .unwrap();
            self.pump_until(Duration::from_secs(5), |_| {
                operation.snapshot().unwrap().state.is_terminal()
            });
            operation.snapshot().unwrap()
        }

        fn close_transport(&mut self) {
            self.session.set_blocking(true);
            self.session
                .disconnect(None, "forced Phase 4 fixture disconnect", None)
                .expect("force the isolated SSH transport to disconnect");
            self.broker
                .close_transport(
                    &self.transport_id,
                    crate::terminal_broker::TerminalGenerationCloseReason::TransportDisconnected,
                )
                .unwrap();
        }
    }

    impl Drop for RemoteFixtureTerminal {
        fn drop(&mut self) {
            if let Some(integration) = self.integration.take() {
                integration.close(&self.session);
            }
            let _ = self.shell_channel.send_eof();
            let _ = self.shell_channel.close();
        }
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn ordinary_ssh_bash_prepares_integration_with_compatible_startup() {
        let broker = crate::terminal_broker::TerminalSessionBroker::phase4_enabled_for_test(4096);
        let mut terminal =
            RemoteFixtureTerminal::connect_user_owned("shellspan", "fixture-user-bash", broker);
        let snapshot = terminal
            .broker
            .snapshot(Some("fixture-user-bash"))
            .unwrap()
            .session
            .unwrap();
        assert_eq!(
            snapshot.integration_state,
            crate::terminal_broker::TerminalIntegrationState::Ready
        );
        assert!(snapshot.prompt_ready);
        let startup_display = String::from_utf8_lossy(&terminal.display);
        assert_eq!(
            startup_display
                .matches("shellspan-bash-login-marker")
                .count(),
            1
        );

        let compatibility = terminal.execute_user_command(
            r#"printf '__bash_compat__%s|%s|%s|%s|%s|%s|%s|%s__' "$HOME" "$TERM" "$(stty size)" "$-" "$LANG" "$SHELLSPAN_BASH_PROFILE_COUNT" "$SHELLSPAN_BASH_RC_COUNT" "$SHELLSPAN_BASH_PROFILE_ORDER"; shopt -q login_shell && printf '__bash_login__'; shellspan_fixture_alias; shellspan_fixture_function"#,
        );
        assert!(compatibility.contains(
            "__bash_compat__/home/shellspan|xterm-256color|30 100|himBHs|C.UTF-8|1|1|:bash_profile:bashrc__"
        ), "unexpected Bash compatibility output: {compatibility:?}");
        assert!(compatibility.contains("__bash_login__"));
        assert!(compatibility.contains("bash-alias-readybash-function-ready"));

        let history = terminal.execute_user_command("builtin history | tail -n 8");
        assert!(history.contains("shellspan-bash-history-ready"));
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn ordinary_ssh_zsh_prepares_integration_with_compatible_startup() {
        let broker = crate::terminal_broker::TerminalSessionBroker::phase4_enabled_for_test(4096);
        let mut terminal =
            RemoteFixtureTerminal::connect_user_owned("shellspan-zsh", "fixture-user-zsh", broker);
        let snapshot = terminal
            .broker
            .snapshot(Some("fixture-user-zsh"))
            .unwrap()
            .session
            .unwrap();
        assert_eq!(
            snapshot.integration_state,
            crate::terminal_broker::TerminalIntegrationState::Ready
        );
        assert!(snapshot.prompt_ready);
        let startup_display = String::from_utf8_lossy(&terminal.display);
        assert_eq!(
            startup_display
                .matches("shellspan-zsh-login-marker")
                .count(),
            1
        );

        let compatibility = terminal.execute_user_command(
            r#"printf '__zsh_compat__%s|%s|%s|%s|%s|%s|%s|%s|%s__' "$HOME" "$TERM" "$(stty size)" "$options[interactive]" "$options[login]" "$LANG" "$SHELLSPAN_ZSHENV_COUNT" "$SHELLSPAN_ZPROFILE_COUNT:$SHELLSPAN_ZSHRC_COUNT:$SHELLSPAN_ZLOGIN_COUNT" "$SHELLSPAN_ZSH_PROFILE_ORDER"; shellspan_fixture_alias; shellspan_fixture_function; [[ -z ${ZDOTDIR+x} ]] && printf '__zdotdir_unset__'"#,
        );
        assert!(compatibility.contains(
            "__zsh_compat__/home/shellspan-zsh|xterm-256color|30 100|on|on|C.UTF-8|1|1:1:1|:zshenv:zprofile:zshrc:zlogin__"
        ), "unexpected Zsh compatibility output: {compatibility:?}");
        assert!(compatibility.contains("zsh-alias-readyzsh-function-ready"));
        assert!(compatibility.contains("__zdotdir_unset__"));

        let history = terminal.execute_user_command("fc -l -8");
        assert!(history.contains("shellspan-zsh-history-ready"));
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn remote_control_failure_cleans_files_without_blocking_the_user_shell() {
        let broker = crate::terminal_broker::TerminalSessionBroker::phase4_enabled_for_test(4096);
        let mut terminal = RemoteFixtureTerminal::connect_user_owned(
            "shellspan",
            "fixture-control-failure",
            broker,
        );
        let remote_root = terminal
            .integration
            .as_ref()
            .expect("remote integration is active")
            .remote_root
            .clone();
        let integration_id = terminal.integration_id.clone();
        terminal
            .integration
            .as_mut()
            .unwrap()
            .disable_after_control_failure(&terminal.session);
        terminal
            .broker
            .integration_channel_closed(
                &terminal.transport_id,
                &integration_id,
                "remoteControlChannelFailed",
            )
            .unwrap();

        write_all_nonblocking(
            &terminal.session,
            &mut terminal.shell_channel,
            b"printf 'control-%s' fallback-alive\n",
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline
            && !String::from_utf8_lossy(&terminal.display).contains("control-fallback-alive")
        {
            terminal.pump_once();
            thread::sleep(Duration::from_millis(5));
        }
        assert!(String::from_utf8_lossy(&terminal.display).contains("control-fallback-alive"));
        write_all_nonblocking(
            &terminal.session,
            &mut terminal.shell_channel,
            b"printf 'control-%s' still-unblocked\n",
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline
            && !String::from_utf8_lossy(&terminal.display).contains("control-still-unblocked")
        {
            terminal.pump_once();
            thread::sleep(Duration::from_millis(5));
        }
        assert!(String::from_utf8_lossy(&terminal.display).contains("control-still-unblocked"));
        let snapshot = terminal
            .broker
            .snapshot(Some(&terminal.transport_id))
            .unwrap()
            .session
            .unwrap();
        assert_eq!(
            snapshot.integration_state,
            crate::terminal_broker::TerminalIntegrationState::Degraded
        );
        terminal.session.set_blocking(true);
        terminal
            .integration
            .take()
            .unwrap()
            .close(&terminal.session);
        let resources_removed = terminal
            .session
            .sftp()
            .unwrap()
            .stat(Path::new(&remote_root))
            .is_err();
        terminal.session.set_blocking(false);
        assert!(resources_removed);
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn remote_prompt_recovers_tty_modes_after_vim_exit() {
        for username in ["shellspan", "shellspan-zsh"] {
            let broker =
                crate::terminal_broker::TerminalSessionBroker::phase4_enabled_for_test(16_384);
            let mut terminal = RemoteFixtureTerminal::connect(
                username,
                &format!("vim-tty-modes-{username}"),
                None,
                broker,
            );
            terminal.execute_user_command(
                r#"work=$(mktemp -d) && cd "$work" && printf 'ivim recovered\033:wq\r' > keys; stty -ixon erase '^H'; before_vim=$(stty -g)"#,
            );
            let display_start = terminal.display.len();
            let result = terminal.execute(
                "vim-tty-modes",
                r#"timeout 30 vim -Nu NONE -i NONE -n -s keys document < /dev/null; printf 'VIM-%s:%s:%s\n' EXIT "$?" "$(stty speed)""#,
            );
            assert_eq!(result.exit_code, Some(0), "{username}: {result:?}");
            let output = String::from_utf8_lossy(&terminal.display[display_start..]);
            assert!(output.contains("VIM-EXIT:0:0\n"), "{username}: {output:?}");

            let output = terminal.execute_user_command(
                r#"after_vim=$(stty -g); if test "$after_vim" = "$before_vim" && test "$(cat document)" = 'vim recovered'; then printf 'RECOVERY-%s\nsecond line\n' VERIFIED; else printf 'Modes before=%s after=%s\n' "$before_vim" "$after_vim"; fi"#,
            );
            assert!(
                output.contains("RECOVERY-VERIFIED\r\nsecond line\r\n"),
                "{username}: {output:?}"
            );

            terminal.execute_user_command("stty -onlcr");
            let output =
                terminal.execute_user_command(r#"printf 'PRESERVE-%s\nsecond line\n' ONLCR"#);
            assert!(
                output.contains("PRESERVE-ONLCR\nsecond line\n"),
                "{username}: {output:?}"
            );
            terminal.execute_user_command(r#"stty "$before_vim""#);
            let integration = terminal.integration.as_ref().unwrap();
            terminal
                .broker
                .arm_display_recovery(
                    &terminal.transport_id,
                    crate::terminal_integration::recovery_token(Path::new(
                        &integration.remote_root,
                    )),
                )
                .unwrap();
            terminal
                .broker
                .observe_display_output(
                    &terminal.transport_id,
                    &String::from_utf8_lossy(&terminal.display),
                )
                .unwrap();
            let display_start = terminal.display.len();
            let killed = terminal.execute(
                "vim-killed",
                r#"vim -Nu NONE -i NONE -n -c 'call timer_start(300, { -> system("kill -KILL " . getpid()) })' document || :"#,
            );
            assert_eq!(killed.exit_code, Some(0), "{username}: {killed:?}");
            let raw = String::from_utf8_lossy(&terminal.display[display_start..]);
            assert!(!raw.contains("\x1b[?1049l"), "{username}: {raw:?}");
            let output = terminal
                .broker
                .observe_display_output(&terminal.transport_id, &raw)
                .unwrap()
                .unwrap()
                .text;
            assert!(
                output.contains("\x1b[?1049h") && output.contains("\x1b[?1049l"),
                "{username}: {output:?}"
            );
            terminal.execute_user_command(r#"stty "$before_vim"; before_nvim=$(stty -g)"#);
            terminal.execute_user_command("sleep 60 & unrelated_pid=$!");
            if username == "shellspan-zsh" {
                // The fixture delays the next SFTP subsystem for longer than
                // the shell's reply window. TTY recovery uses the live control channel.
                terminal.execute_user_command(r#"touch "$HOME/.shellspan-delay-next-sftp""#);
            }
            let display_start = terminal.display.len();
            let killed = terminal.execute(
                "nvim-killed",
                "timeout -s KILL 2 nvim --clean -i NONE -n document || :",
            );
            assert_eq!(killed.exit_code, Some(0), "{username}: {killed:?}");
            let raw = String::from_utf8_lossy(&terminal.display[display_start..]);
            assert!(
                raw.contains("\x1b[?1049h") && !raw.contains("\x1b[?1049l"),
                "{username}: {raw:?}"
            );
            let followup = terminal.execute_user_command(
                r#"test "$(stty -g)" = "$before_nvim" && printf 'NVIM-%s\nsecond line\n' RECOVERED"#,
            );
            assert!(
                followup.contains("NVIM-RECOVERED\r\nsecond line\r\n"),
                "{username}: {followup:?}"
            );
            if username == "shellspan-zsh" {
                let channel = terminal.execute_user_command(
                    r#"test -f "$HOME/.shellspan-delay-next-sftp" && printf 'CONTROL-%s\n' REUSED; rm -f -- "$HOME/.shellspan-delay-next-sftp""#,
                );
                assert!(channel.contains("CONTROL-REUSED\r\n"), "{channel:?}");
            }
            let live = terminal.execute_user_command(r#"kill -0 "$unrelated_pid" && printf 'BACKGROUND-%s\n' ALIVE; kill "$unrelated_pid"; wait "$unrelated_pid" || :"#);
            assert!(
                live.contains("BACKGROUND-ALIVE\r\n"),
                "{username}: {live:?}"
            );
            terminal.execute_user_command(r#"cd "$HOME" && rm -r -- "$work""#);
        }
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn remote_ssh_write_queue_resumes_pinned_control_before_pty_input() {
        use std::sync::mpsc;

        let connection = crate::execution::fixture::isolated_ssh_connection();
        let (_known_hosts, known_hosts_path) =
            crate::connection::trusted_known_hosts_fixture(&connection.host, connection.port);
        let upstream = connect_tcp_stream(&connection.host, connection.port).unwrap();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut downstream, _) = listener.accept().unwrap();
        for (socket, option) in [(&client, libc::SO_SNDBUF), (&downstream, libc::SO_RCVBUF)] {
            let size: libc::c_int = 4096;
            assert_eq!(
                unsafe {
                    libc::setsockopt(
                        socket.as_raw_fd(),
                        libc::SOL_SOCKET,
                        option,
                        (&size as *const libc::c_int).cast(),
                        std::mem::size_of_val(&size) as libc::socklen_t,
                    )
                },
                0
            );
        }
        downstream
            .set_read_timeout(Some(Duration::from_millis(20)))
            .unwrap();
        let (pause_tx, pause_rx) = mpsc::channel();
        let (paused_tx, paused_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        let mut client_writer = downstream.try_clone().unwrap();
        let mut server_writer = upstream.try_clone().unwrap();
        let mut server_reader = upstream;
        let inbound = thread::spawn(move || {
            std::io::copy(&mut server_reader, &mut client_writer).unwrap();
            let _ = client_writer.shutdown(std::net::Shutdown::Write);
        });
        let outbound = thread::spawn(move || {
            let mut buffer = [0; 4096];
            loop {
                if pause_rx.try_recv().is_ok() {
                    paused_tx.send(()).unwrap();
                    resume_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                }
                match downstream.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => server_writer.write_all(&buffer[..count]).unwrap(),
                    Err(error)
                        if matches!(error.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) => {}
                    Err(error) => panic!("SSH proxy read failed: {error}"),
                }
            }
            let _ = server_writer.shutdown(std::net::Shutdown::Write);
        });
        let session = open_authenticated_session(
            client,
            &connection.username,
            connection.auth_method,
            connection.password.as_deref(),
            None,
            None,
            &connection.host,
            connection.port,
            Some(&known_hosts_path),
        )
        .unwrap();
        let mut pty = session.channel_session().unwrap();
        pty.request_pty("xterm", None, Some((80, 24, 0, 0)))
            .unwrap();
        pty.exec("stty -echo; IFS= read -r key; printf 'PTY:%s\\n' \"$key\"")
            .unwrap();
        let mut control = session.channel_session().unwrap();
        control.exec("exec wc -l").unwrap();
        session.set_blocking(false);
        pause_tx.send(()).unwrap();
        paused_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        let mut writes = VecDeque::new();
        let pinned_ticket = (1..=65_536)
            .find(|ticket| {
                writes.push_back(SshWrite::Data {
                    payload: SshPayload::TtyReply {
                        bytes: format!("TTY-RECOVERY {ticket} 1\n").into_bytes(),
                        native: true,
                    },
                    offset: 0,
                });
                match advance_ssh_write_queue(&mut writes, &mut pty, Some(&mut control), None, None)
                {
                    Ok(Some(_)) => false,
                    Err(error) if error.kind() == ErrorKind::WouldBlock => true,
                    _ => panic!("failed to send a complete control reply"),
                }
            })
            .expect("SSH TCP proxy never applied backpressure");
        assert!(ssh_wants_write(&session));
        assert!(control.write_window().remaining > 32_768);
        writes.push_back(SshWrite::pty(b"queued-after-control\n".to_vec()));
        resume_tx.send(()).unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut completed = Vec::new();
        while !writes.is_empty() {
            assert!(
                Instant::now() < deadline,
                "SSH write queue stalled after TCP resumed"
            );
            match advance_ssh_write_queue(&mut writes, &mut pty, Some(&mut control), None, None) {
                Ok(Some(SshWrite::Data { payload, .. })) => {
                    completed.push(payload.bytes().to_vec())
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    wait_for_session_socket(&session, Duration::from_millis(20)).unwrap();
                }
                _ => panic!("unexpected result while resuming SSH writes"),
            }
        }
        assert_eq!(
            completed,
            [
                format!("TTY-RECOVERY {pinned_ticket} 1\n").into_bytes(),
                b"queued-after-control\n".to_vec(),
            ]
        );
        let mut output = Vec::new();
        let mut bytes = [0; 1024];
        let deadline = Instant::now() + Duration::from_secs(5);
        while !output.ends_with(b"PTY:queued-after-control\r\n") {
            assert!(
                Instant::now() < deadline,
                "PTY did not receive queued input: {output:?}"
            );
            match pty.read(&mut bytes) {
                Ok(count) => output.extend_from_slice(&bytes[..count]),
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    wait_for_session_socket(&session, Duration::from_millis(20)).unwrap();
                }
                Err(error) => panic!("failed to read real SSH PTY: {error}"),
            }
        }
        session.set_blocking(true);
        session.set_timeout(5000);
        control.send_eof().unwrap();
        let mut replies = String::new();
        control.read_to_string(&mut replies).unwrap();
        assert_eq!(replies.trim().parse::<usize>().unwrap(), pinned_ticket);
        drop(control);
        drop(pty);
        drop(session);
        outbound.join().unwrap();
        inbound.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn remote_ssh_write_queue_retries_after_silent_window_update() {
        let connection = crate::execution::fixture::isolated_ssh_connection();
        let (_known_hosts, known_hosts_path) =
            crate::connection::trusted_known_hosts_fixture(&connection.host, connection.port);
        let session = open_authenticated_session(
            connect_tcp_stream(&connection.host, connection.port).unwrap(),
            &connection.username,
            connection.auth_method,
            connection.password.as_deref(),
            None,
            None,
            &connection.host,
            connection.port,
            Some(&known_hosts_path),
        )
        .unwrap();
        let mut pty = session.channel_session().unwrap();
        pty.request_pty("xterm", None, Some((80, 24, 0, 0)))
            .unwrap();
        pty.exec("exec sleep 20").unwrap();
        let mut control = session.channel_session().unwrap();
        // Read just enough to reopen the SSH window, then stop reading. No
        // channel output accompanies the window adjustment.
        control
            .exec("sleep 3; head -c 32768 >/dev/null; exec sleep 20")
            .unwrap();
        session.set_blocking(false);
        let fill = [b'x'; 16_384];
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            assert!(
                Instant::now() < deadline,
                "control channel window did not fill"
            );
            match control.write(&fill) {
                Ok(count) => assert!(count > 0),
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    if control.write_window().remaining == 0 && !ssh_wants_write(&session) {
                        break;
                    }
                    wait_for_session_socket(&session, Duration::from_millis(20)).unwrap();
                }
                Err(error) => panic!("failed to fill the SSH channel window: {error}"),
            }
        }

        let reply = b"TTY-RECOVERY 1 1\n";
        let mut writes = VecDeque::from([SshWrite::Data {
            payload: SshPayload::TtyReply {
                bytes: reply.to_vec(),
                native: true,
            },
            offset: 0,
        }]);
        assert!(matches!(
            advance_ssh_write_queue(&mut writes, &mut pty, Some(&mut control), None, None),
            Err(error) if error.kind() == ErrorKind::WouldBlock
        ));
        assert!(!ssh_wants_write(&session));

        let (_waker, wake) = session_wake_pair().unwrap();
        let mut output = [0; 8192];
        let deadline = Instant::now() + Duration::from_secs(5);
        let inbound = session_poll_events(BlockDirections::Inbound);
        loop {
            assert!(
                Instant::now() < deadline,
                "control channel window did not reopen"
            );
            let readable =
                poll_session_events(&session, &wake, inbound, Duration::from_millis(100)).unwrap();
            if readable == 0 {
                if control.write_window().remaining > 0 {
                    break;
                }
                continue;
            }
            assert!(
                matches!(pty.read(&mut output), Err(error) if error.kind() == ErrorKind::WouldBlock)
            );
        }
        assert_eq!(pty.read_window().available, 0);
        assert_eq!(control.read_window().available, 0);
        assert!(!pty.eof() && !control.eof());

        let started = Instant::now();
        wait_for_terminal_session_events(
            &session,
            &pty,
            Some(&control),
            &wake,
            !writes.is_empty(),
            Duration::from_secs(1),
        )
        .unwrap();
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "queued write slept until the idle deadline"
        );
        let completed =
            advance_ssh_write_queue(&mut writes, &mut pty, Some(&mut control), None, None).unwrap();
        assert!(
            matches!(completed, Some(SshWrite::Data { payload, .. }) if payload.bytes() == reply)
        );
        assert!(writes.is_empty());
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn remote_bound_terminal_bash_reuses_source_shell_acceptance() {
        use crate::terminal_broker::{
            TerminalCommandRequestedSettlement, TerminalCommandState, TerminalGeometry,
            TerminalVisibleCommandRoute,
        };

        let broker = crate::terminal_broker::TerminalSessionBroker::phase4_enabled_for_test(4096);
        let mut terminal =
            RemoteFixtureTerminal::connect("shellspan", "fixture-user-ssh-1", None, broker.clone());
        let initial_snapshot = broker
            .snapshot(Some("fixture-user-ssh-1"))
            .unwrap()
            .session
            .unwrap();
        assert_eq!(
            broker
                .remote_visible_command_route("fixture-user-ssh-1")
                .unwrap(),
            TerminalVisibleCommandRoute::TerminalExecute
        );

        let user_setup = terminal.execute_user_command(
            "export SHELLSPAN_USER_ONLY=user-shell-preserved; alias ss_user_alias='printf user-alias-preserved'; cd /tmp",
        );
        assert!(!user_setup.contains("not found"));
        let shared_user_state = terminal.execute(
            "bound-user-state",
            "printf 'env=%s cwd=%s ' \"$SHELLSPAN_USER_ONLY\" \"$PWD\"; ss_user_alias",
        );
        assert_eq!(shared_user_state.exit_code, Some(0));
        assert!(shared_user_state
            .combined_output
            .contains("env=user-shell-preserved cwd=/tmp user-alias-preserved"));

        let interactive = terminal.execute(
            "bound-interactive-shell",
            "case $- in *i*) printf interactive-bash;; *) false;; esac",
        );
        assert_eq!(interactive.exit_code, Some(0));
        assert!(interactive.combined_output.contains("interactive-bash"));

        terminal.execute(
            "bound-agent-state",
            "export SHELLSPAN_AGENT_ONLY=agent-shell-preserved; alias ss_agent_alias='printf agent-alias-preserved'; ss_agent_fn() { printf agent-function-preserved; }; cd /var/tmp",
        );
        let shared_agent_state = terminal.execute_user_command(
            "printf 'env=%s cwd=%s ' \"$SHELLSPAN_AGENT_ONLY\" \"$PWD\"; ss_agent_alias; ss_agent_fn",
        );
        assert!(shared_agent_state.contains(
            "env=agent-shell-preserved cwd=/var/tmp agent-alias-preservedagent-function-preserved"
        ));

        let remote_root = terminal
            .integration
            .as_ref()
            .expect("remote integration stays active")
            .remote_root
            .clone();
        let child = terminal.execute("bound-child-boundary", "env; ls -l /proc/$$/fd");
        assert!(!child.combined_output.contains(&remote_root));
        assert!(!String::from_utf8_lossy(&terminal.display).contains(&remote_root));

        let forged = terminal.execute(
            "bound-raw-forge",
            "python3 -c 'import os; os.write(1, bytes([69,0,55,55,0,47,116,109,112,0]))'",
        );
        assert_eq!(forged.exit_code, Some(0));
        assert_ne!(forged.exit_code, Some(77));

        let display_before_large = terminal.display.len();
        let large = terminal.execute("bound-large-output", "python3 -c 'print(chr(88)*20000)'");
        assert!(large.capture_truncated);
        assert!(terminal.display.len().saturating_sub(display_before_large) > 20_000);

        let exact = terminal.execute(
            "bound-exact",
            "tput setaf 2; printf 'remote-终端'; tput sgr0; false",
        );
        assert_eq!(
            exact.command_line,
            "tput setaf 2; printf 'remote-终端'; tput sgr0; false"
        );
        assert_eq!(exact.exit_code, Some(1));
        assert_eq!(exact.cwd.as_deref(), Some("/var/tmp"));
        assert!(String::from_utf8_lossy(&terminal.display).contains("remote-终端"));

        let mut writes = VecDeque::from([SshWrite::Resize {
            cols: 132,
            rows: 41,
        }]);
        let resize_deadline = Instant::now() + Duration::from_secs(5);
        while !writes.is_empty() {
            assert!(Instant::now() < resize_deadline, "SSH PTY resize timed out");
            match advance_ssh_write_queue(
                &mut writes,
                &mut terminal.shell_channel,
                None,
                None,
                None,
            ) {
                Ok(_) => {}
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    wait_for_session_socket(
                        &terminal.session,
                        Duration::from_millis(SSH_IDLE_WAIT_SLICE_MS),
                    )
                    .expect("wait for SSH transport during PTY resize");
                }
                Err(error) => panic!("SSH PTY resize failed: {error}"),
            }
        }
        broker
            .resize("fixture-user-ssh-1", TerminalGeometry::new(132, 41))
            .unwrap();
        let resize = terminal.execute("bound-resize", "stty size");
        assert!(resize.combined_output.contains("41 132"));

        for (id, requested, expected) in [
            (
                "bound-cancel",
                TerminalCommandRequestedSettlement::Cancelled,
                TerminalCommandState::Cancelled,
            ),
            (
                "bound-timeout",
                TerminalCommandRequestedSettlement::TimedOut,
                TerminalCommandState::TimedOut,
            ),
            (
                "bound-takeover",
                TerminalCommandRequestedSettlement::TakenOver,
                TerminalCommandState::TakenOver,
            ),
        ] {
            let operation = terminal.begin(id, "sleep 30");
            thread::sleep(Duration::from_millis(100));
            let settled = terminal.interrupt(&operation, requested);
            assert_eq!(settled.state, expected);
            terminal
                .broker
                .retire_command(&terminal.transport_id, &settled.command_id)
                .unwrap();
            terminal
                .broker
                .release_agent_lease(
                    &terminal.transport_id,
                    &terminal.agent_session_id,
                    "fixture-task",
                    id,
                )
                .unwrap();
            if expected == TerminalCommandState::TakenOver {
                let wrote = Arc::new(AtomicBool::new(false));
                let wrote_in_closure = Arc::clone(&wrote);
                assert!(terminal
                    .broker
                    .admit_terminal_input(
                        &terminal.transport_id,
                        crate::terminal_broker::TerminalBrokerInputSource::Agent {
                            agent_session_id: terminal.agent_session_id.clone(),
                            task_id: "fixture-task".into(),
                            operation_id: id.into(),
                        },
                        crate::terminal_broker::TerminalInputKind::Text,
                        b"forbidden-after-takeover\n",
                        move || {
                            wrote_in_closure.store(true, AtomicOrdering::Relaxed);
                            Ok(())
                        },
                    )
                    .is_err());
                assert!(!wrote.load(AtomicOrdering::Relaxed));
            }
        }

        let side_effect = terminal.begin(
            "bound-disconnect",
            "printf 'once\\n' >> /tmp/shellspan-bound-side-effect; sleep 30",
        );
        terminal.pump_until(Duration::from_secs(5), |_| {
            side_effect.snapshot().unwrap().state == TerminalCommandState::Running
        });
        thread::sleep(Duration::from_millis(100));
        terminal.close_transport();
        assert_eq!(
            side_effect.snapshot().unwrap().state,
            TerminalCommandState::Uncertain
        );
        drop(terminal);

        let mut reconnected = RemoteFixtureTerminal::connect(
            "shellspan",
            "fixture-user-ssh-2",
            Some("fixture-user-ssh-1"),
            broker.clone(),
        );
        let reconnected_snapshot = broker
            .snapshot(Some("fixture-user-ssh-2"))
            .unwrap()
            .session
            .unwrap();
        assert_eq!(
            reconnected_snapshot.terminal_session_id,
            initial_snapshot.terminal_session_id
        );
        assert_eq!(reconnected_snapshot.terminal_generation, 2);
        assert!(broker
            .observe_raw_output("fixture-user-ssh-1", b"stale")
            .is_err());
        let count = reconnected.execute(
            "bound-reconcile",
            "wc -l < /tmp/shellspan-bound-side-effect; rm -f /tmp/shellspan-bound-side-effect",
        );
        assert!(count.combined_output.contains('1'));
        assert!(count.no_auto_replay);
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn remote_native_shell_jobs_bash_and_zsh() {
        use crate::agent_runtime::AgentToolTargetNative;
        use crate::terminal_broker::TerminalCommandState;
        let first_count = regex::Regex::new(r"first-count:\s*1:end").unwrap();
        let replay_count = regex::Regex::new(r"replay-count:\s*1:end").unwrap();
        for username in ["shellspan", "shellspan-zsh"] {
            let broker =
                crate::terminal_broker::TerminalSessionBroker::phase4_enabled_for_test(16_384);
            let mut terminal = RemoteFixtureTerminal::connect(
                username,
                &format!("native-jobs-{username}"),
                None,
                broker.clone(),
            );
            terminal.execute_user_command("set -o monitor");
            terminal.execute_user_command("export SS_JOB_STATE=kept; alias ss_job_alias='printf ssh-alias'; ss_job_fn(){ printf ssh-function; }; cd /tmp");
            let target = AgentToolTargetNative::Remote {
                target_id: "ssh-job-owner".into(),
                session_id: terminal.transport_id.clone(),
                profile_id: None,
                host: "127.0.0.1".into(),
                port: 22222,
                username: username.into(),
                root_path: None,
                local_root: None,
            };
            let launch = |terminal: &mut RemoteFixtureTerminal, source: &str| {
                let id = format!("ssh-job-{}", Uuid::new_v4());
                let job = broker
                    .prepare_shell_job(
                        &terminal.transport_id,
                        &target,
                        &terminal.agent_session_id,
                        "fixture-task",
                        &id,
                        source,
                    )
                    .unwrap();
                let result =
                    terminal.execute_submission(&id, source, Some(&job.submitted_command_line));
                assert_eq!(result.state, TerminalCommandState::Completed, "{result:?}");
                assert_eq!(result.exit_code, Some(0), "{result:?}");
                job
            };
            let observe = |terminal: &mut RemoteFixtureTerminal,
                           job: &crate::terminal_jobs::NativeShellJob,
                           stop: bool| {
                let fresh = broker
                    .shell_job(
                        &job.process_handle,
                        "ssh-job-owner",
                        &terminal.agent_session_id,
                        "fixture-task",
                    )
                    .unwrap();
                if matches!(fresh.state.as_str(), "exited" | "uncertain") {
                    return fresh;
                }
                let id = format!("ssh-job-control-{}", Uuid::new_v4());
                let line = broker.prepare_shell_job_control(&fresh, &id, stop).unwrap();
                let result = terminal.execute_submission(&id, &line, Some(&line));
                assert_eq!(result.state, TerminalCommandState::Completed, "{result:?}");
                broker
                    .shell_job(
                        &job.process_handle,
                        "ssh-job-owner",
                        &terminal.agent_session_id,
                        "fixture-task",
                    )
                    .unwrap()
            };
            let settle = |terminal: &mut RemoteFixtureTerminal,
                          job: &crate::terminal_jobs::NativeShellJob| {
                let deadline = Instant::now() + Duration::from_secs(8);
                loop {
                    let job = observe(terminal, job, false);
                    if matches!(job.state.as_str(), "exited" | "uncertain") {
                        break job;
                    }
                    assert!(Instant::now() < deadline, "{job:?}");
                    thread::sleep(Duration::from_millis(20));
                }
            };
            let path = format!("/tmp/shellspan-job-once-{}", Uuid::new_v4());
            let inherited_path = format!("{path}.state");
            let first = launch(&mut terminal,&format!("printf 'once\\n' >> {path}; {{ ss_job_alias; ss_job_fn; printf ':ssh-job-state:%s:%s:' \"$SS_JOB_STATE\" \"$PWD\"; cd /; printf ':child-cwd:%s:' \"$PWD\"; }} >| {inherited_path}; printf '\\033[32mssh-early\\033[0m'; sleep 2; printf ssh-one-end"));
            let second = launch(&mut terminal, "sleep 0.2; printf ssh-two-end; exit 7");
            assert_eq!(
                terminal
                    .execute("parallel-foreground", "printf ssh-foreground")
                    .exit_code,
                Some(0)
            );
            assert_eq!(observe(&mut terminal, &first, false).state, "running");
            assert_eq!(settle(&mut terminal, &second).exit_code, Some(7));
            assert_eq!(settle(&mut terminal, &first).exit_code, Some(0));
            assert!(String::from_utf8_lossy(&terminal.display).contains("\x1b[32mssh-early\x1b[0m"));
            assert_eq!(
                broker
                    .snapshot(Some(&terminal.transport_id))
                    .unwrap()
                    .session
                    .unwrap()
                    .current_directory
                    .as_deref(),
                Some("/tmp"),
                "background cwd polluted the parent control stream"
            );
            let once = terminal.execute("verify-once", &format!("printf 'first-count:%s:end' \"$(wc -l < {path})\"; cat {inherited_path}; rm {path} {inherited_path}"));
            assert!(first_count.is_match(&once.combined_output));
            assert!(
                once.combined_output
                    .contains("ssh-aliasssh-function:ssh-job-state:kept:/tmp::child-cwd:/:"),
                "{once:?}"
            );
            terminal.execute("custom-ifs", "IFS=:");
            let survivor = launch(&mut terminal, "sleep 60");
            let stopped = launch(&mut terminal, "sleep 60");
            terminal.execute(
                "stop-native-job",
                &format!("builtin kill -s STOP '%( : {};'", stopped.process_handle),
            );
            assert_eq!(observe(&mut terminal, &stopped, false).state, "stopped");
            observe(&mut terminal, &stopped, true);
            assert_eq!(settle(&mut terminal, &stopped).state, "exited");
            assert_eq!(observe(&mut terminal, &survivor, false).state, "running");
            observe(&mut terminal, &survivor, true);
            assert_eq!(settle(&mut terminal, &survivor).state, "exited");
            terminal.execute("restore-ifs", "unset IFS");
            let quick: Vec<_> = (0..8)
                .map(|index| launch(&mut terminal, &format!("sleep 0.5; exit {index}")))
                .collect();
            let long = format!(
                ": {}\nprintf ssh-long-done",
                shlex::try_quote(&"'\"".repeat(1400)).unwrap()
            );
            assert!(long.len() <= 8192);
            for index in 0..6 {
                assert_eq!(
                    terminal
                        .execute(&format!("long-native-concurrent-{index}"), &long)
                        .exit_code,
                    Some(0)
                );
            }
            for (index, job) in quick.iter().enumerate() {
                assert_eq!(settle(&mut terminal, job).exit_code, Some(index as i32));
            }
            let replay_path = format!("/tmp/shellspan-job-replay-{}", Uuid::new_v4());
            let replay_display_start = terminal.display.len();
            let disconnected=launch(&mut terminal,&format!("printf 'once\\n' >> {replay_path}; printf '\\033[32mreconnect-prefix\\033[0m'; sleep 60"));
            let prefix_deadline = Instant::now() + Duration::from_secs(3);
            while !String::from_utf8_lossy(&terminal.display[replay_display_start..])
                .contains("\x1b[32mreconnect-prefix\x1b[0m")
            {
                assert!(
                    Instant::now() < prefix_deadline,
                    "background prefix never ran before disconnect"
                );
                terminal.pump_once();
                thread::sleep(Duration::from_millis(2));
            }
            let previous = terminal.transport_id.clone();
            terminal.close_transport();
            assert_eq!(
                broker
                    .shell_job(
                        &disconnected.process_handle,
                        "ssh-job-owner",
                        &terminal.agent_session_id,
                        "fixture-task"
                    )
                    .unwrap()
                    .state,
                "uncertain"
            );
            let mut reconnected = RemoteFixtureTerminal::connect(
                username,
                &format!("native-jobs-reconnect-{username}"),
                Some(&previous),
                broker.clone(),
            );
            let stale = broker
                .shell_job(
                    &disconnected.process_handle,
                    "ssh-job-owner",
                    &terminal.agent_session_id,
                    "fixture-task",
                )
                .unwrap();
            assert!(broker
                .prepare_shell_job_control(&stale, "stale-control", true)
                .is_err());
            assert!(stale.control_lost);
            let replay = reconnected.execute(
                "verify-no-background-replay",
                &format!(
                    "printf 'replay-count:%s:end' \"$(wc -l < {replay_path})\"; rm {replay_path}"
                ),
            );
            assert!(
                replay_count.is_match(&replay.combined_output),
                "background source replayed after reconnect: {replay:?}"
            );
            drop(reconnected);
        }
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn remote_native_complete_scripts_bash_and_zsh() {
        use crate::terminal_broker::{
            TerminalBrokerInputSource, TerminalCommandRequestedSettlement, TerminalCommandState,
            TerminalInputKind,
        };
        for username in ["shellspan", "shellspan-zsh"] {
            let broker =
                crate::terminal_broker::TerminalSessionBroker::phase4_enabled_for_test(16_384);
            let mut terminal = RemoteFixtureTerminal::connect(
                username,
                &format!("native-script-{username}"),
                None,
                broker.clone(),
            );
            assert!(
                broker.native_input_enabled(&terminal.transport_id).unwrap(),
                "{username} failed to advertise native editor support"
            );
            let path = format!("/tmp/shellspan-native-script-{}", Uuid::new_v4());
            for flow in ["ixon", "-ixon"] {
                terminal.execute_user_command(&format!("stty {flow}"));
                let command = format!("  export SHELLSPAN_NATIVE_STATE=kept\nalias ss_native_alias='printf alias-kept'\nss_native_fn() {{ printf function-kept; }}\ncd /tmp\nprintf '\\033[32mnative-early\\033[0m'; sleep 1\ncat <<'END_NATIVE'\nquoted '\"' with\tliteral Tab\nEND_NATIVE\nprintf '%s\\n' one >> {path}\nprintf '%s\\n' two >> {path}\nfalse\n");
                let display_start = terminal.display.len();
                let operation = terminal.begin("native-complete", &command);
                let deadline = Instant::now() + Duration::from_secs(4);
                while !String::from_utf8_lossy(&terminal.display[display_start..])
                    .contains("\x1b[32mnative-early\x1b[0m")
                {
                    assert!(
                        Instant::now() < deadline,
                        "native script never streamed early output: {:?}",
                        operation.snapshot().unwrap()
                    );
                    terminal.pump_once();
                    thread::sleep(Duration::from_millis(2));
                }
                assert!(
                    !operation.snapshot().unwrap().state.is_terminal(),
                    "output was delayed until script completion"
                );
                terminal.pump_until(Duration::from_secs(5), |_| {
                    operation.snapshot().unwrap().state.is_terminal()
                });
                let drain = Instant::now() + Duration::from_millis(75);
                while Instant::now() < drain {
                    terminal.pump_once();
                    thread::sleep(Duration::from_millis(2));
                }
                let snapshot = operation.snapshot().unwrap();
                assert_eq!(
                    snapshot.state,
                    TerminalCommandState::Completed,
                    "{username}: {snapshot:?}"
                );
                assert_eq!(snapshot.command_line, command);
                assert_eq!(snapshot.exit_code, Some(1));
                assert!(
                    snapshot
                        .combined_output
                        .contains("quoted '\"' with\tliteral Tab"),
                    "{snapshot:?}"
                );
                broker
                    .retire_command(&terminal.transport_id, &snapshot.command_id)
                    .unwrap();
                broker
                    .release_agent_lease(
                        &terminal.transport_id,
                        &terminal.agent_session_id,
                        "fixture-task",
                        "native-complete",
                    )
                    .unwrap();
                terminal.pump_until(Duration::from_secs(3), |snapshot| snapshot.prompt_ready);
                let state = terminal.execute("native-state", &format!("ss_native_alias; ss_native_fn; printf ':%s:%s:' \"$SHELLSPAN_NATIVE_STATE\" \"$PWD\"; wc -l < {path}; rm {path}; stty -a"));
                assert!(
                    state
                        .combined_output
                        .contains("alias-keptfunction-kept:kept:/tmp:"),
                    "{state:?}"
                );
                assert!(
                    state.combined_output.contains("2\r\n"),
                    "script side effects were not unique: {state:?}"
                );
                let pattern = if flow == "ixon" {
                    r"(?:^|[\s;])ixon(?:[\s;]|$)"
                } else {
                    r"(?:^|[\s;])-ixon(?:[\s;]|$)"
                };
                assert!(
                    regex::Regex::new(pattern)
                        .unwrap()
                        .is_match(&state.combined_output),
                    "TTY flow control changed: {state:?}"
                );
            }
            for requested in [
                TerminalCommandRequestedSettlement::Cancelled,
                TerminalCommandRequestedSettlement::TakenOver,
            ] {
                let script = format!("printf forbidden > {path}\nprintf residue >> {path}");
                let operation = terminal.begin_with_submit("native-edit-cancel", &script, false);
                thread::sleep(Duration::from_millis(100));
                terminal.pump_once();
                operation.request_settlement(requested).unwrap();
                operation.settle_unsubmitted().unwrap();
                broker
                    .retire_command(&terminal.transport_id, &operation.command_id().unwrap())
                    .unwrap();
                let native_clear = broker.command_shell(&terminal.transport_id).unwrap()
                    == TerminalShellKind::Bash;
                if native_clear {
                    broker
                        .expect_native_clear(&terminal.transport_id, "native-edit-cancel")
                        .unwrap();
                }
                let recovery = if native_clear {
                    b"\x18\x04".as_slice()
                } else {
                    b"\x03".as_slice()
                };
                broker
                    .admit_terminal_input(
                        &terminal.transport_id,
                        TerminalBrokerInputSource::System {
                            operation_id: "native-edit-cancel".into(),
                        },
                        if native_clear {
                            TerminalInputKind::SystemControl
                        } else {
                            TerminalInputKind::Interrupt
                        },
                        recovery,
                        || {
                            write_all_nonblocking(
                                &terminal.session,
                                &mut terminal.shell_channel,
                                recovery,
                            )
                        },
                    )
                    .unwrap();
                if native_clear {
                    let clear_transport = terminal.transport_id.clone();
                    terminal.pump_until(Duration::from_secs(3), |_| {
                        broker
                            .wait_native_clear(
                                &clear_transport,
                                "native-edit-cancel",
                                Duration::ZERO,
                            )
                            .unwrap()
                    });
                }
                broker
                    .release_agent_lease(
                        &terminal.transport_id,
                        &terminal.agent_session_id,
                        "fixture-task",
                        "native-edit-cancel",
                    )
                    .unwrap();
                terminal.pump_until(Duration::from_secs(5), |snapshot| snapshot.prompt_ready);
                terminal.execute_user_command("");
                let check = terminal.execute("native-no-residue", &format!("test ! -e {path}"));
                assert_eq!(
                    check.exit_code,
                    Some(0),
                    "cancelled edit buffer executed on user Enter: {check:?}"
                );
            }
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
                let script =
                    format!("printf 'once\\n' >> {path}\nsleep 30\nprintf forbidden >> {path}");
                let operation = terminal.begin("native-running-interrupt", &script);
                thread::sleep(Duration::from_millis(150));
                let result = terminal.interrupt(&operation, requested);
                assert_eq!(result.state, expected, "{username}: {result:?}");
                broker
                    .retire_command(&terminal.transport_id, &result.command_id)
                    .unwrap();
                broker
                    .release_agent_lease(
                        &terminal.transport_id,
                        &terminal.agent_session_id,
                        "fixture-task",
                        "native-running-interrupt",
                    )
                    .unwrap();
                terminal.pump_until(Duration::from_secs(5), |snapshot| snapshot.prompt_ready);
                let result =
                    terminal.execute("native-running-no-tail", &format!("cat {path}; rm {path}"));
                assert!(result.combined_output.contains("once\r\n"), "{result:?}");
                assert!(
                    !result.combined_output.contains("forbidden"),
                    "interrupted script executed its remaining lines: {result:?}"
                );
            }
            let old_transport = terminal.transport_id.clone();
            let old_integration = terminal.integration_id.clone();
            let generation = broker
                .snapshot(Some(&old_transport))
                .unwrap()
                .session
                .unwrap()
                .terminal_generation;
            let operation = terminal.begin(
                "native-disconnect",
                &format!("printf 'once\\n' >> {path}\nsleep 30"),
            );
            terminal.pump_until(Duration::from_secs(5), |_| {
                operation.snapshot().unwrap().state == TerminalCommandState::Running
            });
            thread::sleep(Duration::from_millis(150));
            terminal.close_transport();
            assert_eq!(
                operation.snapshot().unwrap().state,
                TerminalCommandState::Uncertain
            );
            assert!(operation.snapshot().unwrap().no_auto_replay);
            drop(terminal);
            let replacement = format!("native-replacement-{username}");
            let mut reconnected = RemoteFixtureTerminal::connect(
                username,
                &replacement,
                Some(&old_transport),
                broker.clone(),
            );
            assert!(
                broker
                    .snapshot(Some(&replacement))
                    .unwrap()
                    .session
                    .unwrap()
                    .terminal_generation
                    > generation
            );
            assert!(broker
                .accept_integration_event(
                    &old_transport,
                    &old_integration,
                    crate::terminal_integration::TerminalIntegrationControlEvent::NativeInput {
                        enabled: true
                    }
                )
                .is_err());
            let result = reconnected.execute(
                "native-disconnect-no-replay",
                &format!("wc -l < {path}; rm {path}"),
            );
            assert!(
                result.combined_output.contains("1\r\n"),
                "script was replayed after reconnect: {result:?}"
            );
        }
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn remote_bound_terminal_zsh_reuses_source_shell_smoke() {
        let broker = crate::terminal_broker::TerminalSessionBroker::phase4_enabled_for_test(4096);
        let mut terminal =
            RemoteFixtureTerminal::connect("shellspan-zsh", "fixture-user-zsh-bound", None, broker);
        let user_setup = terminal.execute_user_command(
            "export SHELLSPAN_ZSH_USER=from-user; alias ss_zsh_user='printf zsh-user-alias'",
        );
        assert!(!user_setup.contains("not found"));
        let interactive = terminal.execute(
            "zsh-interactive-shell",
            "[[ -o interactive ]] && printf '%s:' \"$SHELLSPAN_ZSH_USER\"; ss_zsh_user",
        );
        assert_eq!(interactive.exit_code, Some(0));
        assert!(interactive
            .combined_output
            .contains("from-user:zsh-user-alias"));
        terminal.execute("zsh-export", "export SHELLSPAN_ZSH_PHASE4=kept");
        terminal.execute("zsh-alias-set", "alias ss_zsh_phase4='printf zsh-alias'");
        let value =
            terminal.execute_user_command("printf '%s:' \"$SHELLSPAN_ZSH_PHASE4\"; ss_zsh_phase4");
        assert!(value.contains("kept:zsh-alias"));
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn stalled_native_startup_reconnects_to_a_usable_plain_ssh_pty() {
        use crate::connection::terminal_deadline::{
            complete, mark_native_startup_started, run_with_plain_ssh_fallback,
            PlainSshRetryReason, TerminalStartupMode,
        };

        let connection = crate::execution::fixture::isolated_ssh_connection();
        let (_known_hosts, known_hosts_path) =
            crate::connection::trusted_known_hosts_fixture(&connection.host, connection.port);
        let mut attempts = Vec::new();
        let (output, deadline_failure) = run_with_plain_ssh_fallback(
            Instant::now() + Duration::from_secs(2),
            || false,
            |mode| -> Result<String, String> {
                attempts.push(mode.clone());
                let session = crate::connection::open_authenticated_session(
                    crate::connection::connect_tcp_stream(&connection.host, connection.port)?,
                    &connection.username,
                    connection.auth_method,
                    connection.password.as_deref(),
                    None,
                    None,
                    &connection.host,
                    connection.port,
                    Some(&known_hosts_path),
                )
                .map_err(|error| error.message())?;
                let mut pty = session
                    .channel_session()
                    .map_err(|error| error.to_string())?;
                if mode == TerminalStartupMode::Initial {
                    mark_native_startup_started(Duration::from_secs(2))?;
                    // Hold an actual SSH channel read beyond the native deadline.
                    pty.exec("exec sleep 10")
                        .map_err(|error| error.to_string())?;
                    pty.read(&mut [0]).map_err(|error| error.to_string())?;
                    return Err("stalled native channel closed".into());
                }
                pty.request_pty("xterm-256color", None, Some((80, 24, 0, 0)))
                    .map_err(|error| error.to_string())?;
                pty.shell().map_err(|error| error.to_string())?;
                pty.write_all(b"printf 'plain-%s\\n' fallback-ready; exit\n")
                    .map_err(|error| error.to_string())?;
                let mut output = String::new();
                pty.read_to_string(&mut output)
                    .map_err(|error| error.to_string())?;
                complete()?;
                Ok(output)
            },
        );
        assert_eq!(
            attempts,
            [
                TerminalStartupMode::Initial,
                TerminalStartupMode::PlainRetry(PlainSshRetryReason::NativeTimeout)
            ]
        );
        assert_eq!(deadline_failure, None);
        assert!(output.unwrap().contains("plain-fallback-ready"));
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn slow_startup_sftp_uses_the_native_budget_and_can_be_cancelled() {
        use crate::connection::terminal_deadline::{
            complete, mark_native_startup_started, native_preparation_timeout,
            run_with_plain_ssh_fallback, TerminalStartupMode,
        };

        let connection = crate::execution::fixture::isolated_ssh_connection();
        let (_known_hosts, known_hosts_path) =
            crate::connection::trusted_known_hosts_fixture(&connection.host, connection.port);
        let open = || {
            crate::connection::open_authenticated_session(
                crate::connection::connect_tcp_stream(&connection.host, connection.port)?,
                &connection.username,
                connection.auth_method,
                connection.password.as_deref(),
                None,
                None,
                &connection.host,
                connection.port,
                Some(&known_hosts_path),
            )
            .map_err(|error| error.message())
        };
        let control = open().unwrap();
        for cancel_during_sftp in [false, true] {
            run_ssh_setup_command(
                &control,
                r#"touch "$HOME/.shellspan-delay-next-startup-sftp""#,
            )
            .unwrap();
            let cancelled = Arc::new(AtomicBool::new(false));
            let watched = Arc::clone(&cancelled);
            let mut cancel_worker = None;
            let mut seen_modes = Vec::new();
            let start = Instant::now();
            let (result, failure) = run_with_plain_ssh_fallback(
                Instant::now() + Duration::from_secs(5),
                move || watched.load(AtomicOrdering::SeqCst),
                |mode| {
                    seen_modes.push(mode);
                    let session = open()?;
                    let original_timeout = session.timeout();
                    assert_eq!(original_timeout, 15_000);
                    mark_native_startup_started(Duration::from_secs(25))?;
                    let sftp_started = Instant::now();
                    let identity = {
                        let _transfer = native_preparation_timeout(&session)?;
                        if cancel_during_sftp {
                            let flag = Arc::clone(&cancelled);
                            cancel_worker = Some(thread::spawn(move || {
                                thread::sleep(Duration::from_secs(1));
                                flag.store(true, AtomicOrdering::SeqCst);
                            }));
                        }
                        detect_remote_login_shell_identity(&session, &connection.username)
                    };
                    assert_eq!(session.timeout(), original_timeout);
                    let identity = identity?;
                    assert_eq!(identity.shell, TerminalShellKind::Bash);
                    assert!(sftp_started.elapsed() >= Duration::from_secs(16));
                    complete()
                },
            );
            assert_eq!(seen_modes, [TerminalStartupMode::Initial]);
            if cancel_during_sftp {
                cancel_worker.unwrap().join().unwrap();
                assert!(result.is_err());
                assert_eq!(failure.as_deref(), Some("SSH connection cancelled"));
                assert!(start.elapsed() < Duration::from_secs(8));
                run_ssh_setup_command(
                    &control,
                    r#"test ! -e "$HOME/.shellspan-delay-next-startup-sftp""#,
                )
                .expect("the remote SFTP subsystem must have entered its wait");
            } else {
                assert_eq!(result, Ok(()));
                assert_eq!(failure, None);
            }
        }
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn ordinary_ssh_unsupported_shell_is_unavailable_without_a_second_transport() {
        let mut connection = crate::execution::fixture::isolated_ssh_connection();
        connection.username = "shellspan-sh".into();
        let (_known_hosts, known_hosts_path) =
            crate::connection::trusted_known_hosts_fixture(&connection.host, connection.port);
        let session = crate::connection::open_authenticated_session(
            crate::connection::connect_tcp_stream(&connection.host, connection.port).unwrap(),
            &connection.username,
            connection.auth_method,
            connection.password.as_deref(),
            None,
            None,
            &connection.host,
            connection.port,
            Some(&known_hosts_path),
        )
        .unwrap();
        assert_eq!(
            detect_remote_login_shell(&session, &connection.username).unwrap(),
            TerminalShellKind::Unsupported
        );
        assert_eq!(
            RemoteSshShellIntegration::prepare(&session, &connection.username)
                .err()
                .as_deref(),
            Some("TERMINAL_INTEGRATION_UNSUPPORTED_REMOTE_SHELL")
        );

        let mut ordinary_shell = session.channel_session().unwrap();
        ordinary_shell
            .request_pty("xterm-256color", None, Some((80, 24, 0, 0)))
            .unwrap();
        ordinary_shell.shell().unwrap();
        session.set_blocking(false);
        write_all_nonblocking(
            &session,
            &mut ordinary_shell,
            b"printf 'unsupported-%s' fallback-ready\n",
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut output = Vec::new();
        let mut buffer = [0_u8; 1024];
        while Instant::now() < deadline
            && !String::from_utf8_lossy(&output).contains("unsupported-fallback-ready")
        {
            match ordinary_shell.read(&mut buffer) {
                Ok(read) if read > 0 => output.extend_from_slice(&buffer[..read]),
                Ok(_) => thread::sleep(Duration::from_millis(5)),
                Err(error) if is_retryable_channel_error_kind(error.kind()) => {
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("ordinary unsupported-shell fallback failed: {error}"),
            }
        }
        assert!(String::from_utf8_lossy(&output).contains("unsupported-fallback-ready"));
        let _ = ordinary_shell.send_eof();
        let _ = ordinary_shell.close();
        session.set_blocking(true);

        let broker = crate::terminal_broker::TerminalSessionBroker::phase4_enabled_for_test(64);
        broker
            .attach_transport(
                "fixture-user-unsupported",
                None,
                crate::terminal_broker::TerminalTransportKind::SshPty,
                crate::terminal_broker::TerminalGeometry::new(80, 24),
            )
            .unwrap();
        broker
            .mark_integration_unavailable(
                "fixture-user-unsupported",
                TerminalShellKind::Unsupported,
                "unsupportedRemoteShell",
            )
            .unwrap();
        let snapshot = broker
            .snapshot(Some("fixture-user-unsupported"))
            .unwrap()
            .session
            .unwrap();
        assert_eq!(
            snapshot.integration_state,
            crate::terminal_broker::TerminalIntegrationState::Unavailable
        );
        assert!(snapshot.integration_capabilities.is_empty());
        assert_eq!(
            broker
                .remote_visible_command_route("fixture-user-unsupported")
                .unwrap(),
            crate::terminal_broker::TerminalVisibleCommandRoute::Unavailable
        );
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn ordinary_ssh_without_sftp_falls_back_to_a_usable_shell() {
        let mut connection = crate::execution::fixture::isolated_ssh_connection();
        connection.port = std::env::var("SHELLSPAN_E2E_SSH_NO_SFTP_PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(22_224);
        let (_known_hosts, known_hosts_path) =
            crate::connection::trusted_known_hosts_fixture(&connection.host, connection.port);
        let session = crate::connection::open_authenticated_session(
            crate::connection::connect_tcp_stream(&connection.host, connection.port).unwrap(),
            &connection.username,
            connection.auth_method,
            connection.password.as_deref(),
            connection.private_key_data.as_deref(),
            connection.passphrase.as_deref(),
            &connection.host,
            connection.port,
            Some(&known_hosts_path),
        )
        .unwrap();
        let prepare_error = match RemoteSshShellIntegration::prepare(&session, &connection.username)
        {
            Ok(_) => panic!("the no-SFTP fixture unexpectedly prepared integration"),
            Err(error) => error,
        };
        assert!(
            prepare_error.contains("SFTP") || prepare_error.contains("remote login shell"),
            "unexpected no-SFTP preparation error: {prepare_error}"
        );

        let mut ordinary_shell = session.channel_session().unwrap();
        ordinary_shell
            .request_pty("xterm-256color", None, Some((80, 24, 0, 0)))
            .unwrap();
        ordinary_shell.shell().unwrap();
        session.set_blocking(false);
        write_all_nonblocking(
            &session,
            &mut ordinary_shell,
            b"printf 'sftp-%s' fallback-ready\n",
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut output = Vec::new();
        let mut buffer = [0_u8; 1024];
        while Instant::now() < deadline
            && !String::from_utf8_lossy(&output).contains("sftp-fallback-ready")
        {
            match ordinary_shell.read(&mut buffer) {
                Ok(read) if read > 0 => output.extend_from_slice(&buffer[..read]),
                Ok(_) => thread::sleep(Duration::from_millis(5)),
                Err(error) if is_retryable_channel_error_kind(error.kind()) => {
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("no-SFTP ordinary shell fallback failed: {error}"),
            }
        }
        assert!(String::from_utf8_lossy(&output).contains("sftp-fallback-ready"));
        session.set_blocking(true);
        let _ = ordinary_shell.send_eof();
        let _ = ordinary_shell.close();
    }

    #[test]
    #[ignore = "requires the isolated tests/ssh-e2e Docker service"]
    fn remote_integration_scope_cleans_resources_after_post_prepare_failure() {
        let connection = crate::execution::fixture::isolated_ssh_connection();
        let (_known_hosts, known_hosts_path) =
            crate::connection::trusted_known_hosts_fixture(&connection.host, connection.port);
        let session = crate::connection::open_authenticated_session(
            crate::connection::connect_tcp_stream(&connection.host, connection.port).unwrap(),
            &connection.username,
            connection.auth_method,
            connection.password.as_deref(),
            connection.private_key_data.as_deref(),
            connection.passphrase.as_deref(),
            &connection.host,
            connection.port,
            Some(&known_hosts_path),
        )
        .unwrap();
        let integration = RemoteSshShellIntegration::prepare(&session, &connection.username)
            .expect("prepare scoped remote integration resources");
        let remote_root = integration.remote_root.clone();
        let expected_managed = format!(
            "/{}/run/integration/",
            crate::path_utils::remote_server_directory_name()
        );
        assert!(
            remote_root.contains(&expected_managed)
                || remote_root.contains("/.shellspan-terminal-integration-")
        );
        assert!(!remote_root.contains("agent-terminal"));
        let mut integration = Some(integration);

        let error = with_remote_integration_cleanup(&session, &mut integration, |_| {
            Err::<(), _>(ConnectionError::Other {
                message: "injected post-prepare failure".into(),
            })
        })
        .unwrap_err();
        assert_eq!(error.message(), "injected post-prepare failure");
        assert!(integration.is_none());
        assert!(session
            .sftp()
            .unwrap()
            .stat(Path::new(&remote_root))
            .is_err());
    }

    #[test]
    fn native_ssh_unavailable_reason_distinguishes_upload_failures() {
        assert_eq!(
            native_ssh_unavailable_reason("TERMINAL_NATIVE_UPLOAD_FAILED"),
            "nativeUploadFailed"
        );
        assert_eq!(
            native_ssh_unavailable_reason("nativeStartupTimedOut"),
            "nativeStartupTimedOut"
        );
        assert_eq!(
            native_ssh_unavailable_reason("remoteGlibcTooOld:2.27:2.28"),
            "remoteGlibcTooOld:2.27:2.28"
        );
        assert_eq!(
            native_ssh_unavailable_reason("TERMINAL_NATIVE_ARTIFACTS_UNAVAILABLE"),
            SSH_NATIVE_RESOURCES_UNAVAILABLE
        );
        assert_eq!(
            native_ssh_unavailable_reason("TERMINAL_NATIVE_PROFILE_UNSUPPORTED"),
            "nativeProfileMismatch"
        );
    }
