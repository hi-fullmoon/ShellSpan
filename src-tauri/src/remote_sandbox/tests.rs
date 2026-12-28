use super::*;
use crate::agent_runtime::{
    AgentExecutionSurface, AgentSessionPermissionMode, AgentSessionTarget, AgentToolResultStatus,
    ModelToolCall, NativeToolAdapter, NativeToolEngine, NativeToolRequest, NativeToolRuntime,
    NativeToolServices,
};
use crate::keychain::CredentialManager;
use crate::models::{
    AuthMethod, ManagedSession, ProfileAuthMethod, ProfileRow, SessionCommandSender,
    SessionIdentity, SessionManager, SessionStatus, SessionTerminalKind, StatusEvent,
};

const WORKSPACE: &str = "/srv/shellspan-workspaces/project";

fn profile(port: u16) -> ProfileRow {
    ProfileRow {
        id: "bwrap-e2e".into(),
        name: "Bubblewrap fixture".into(),
        host: "127.0.0.1".into(),
        port,
        username: "sandbox".into(),
        auth_method: ProfileAuthMethod::Password,
        keychain_key_id: None,
        jump_host_config: None,
        organization_json: None,
        created_at: 1,
        updated_at: 1,
        transport_mode: crate::models::SshTransportMode::Builtin,
        openssh_alias: None,
        remote_helper_mode: crate::models::RemoteHelperMode::Off,
    }
}

fn set_policy(db: &Database, profile: &ProfileRow, mode: Mode) {
    let prior = db.profile_sandbox(&profile.id).unwrap();
    let policy = Policy {
        mode,
        workspace: WORKSPACE.into(),
        strict_l3: None,
        network: None,
    };
    db.save_profile_sandbox(&profile.id, &prior.binding, Some(policy))
        .unwrap();
}

#[test]
fn connection_policy_rejects_paths_outside_the_administrator_workspace_tree() {
    for invalid in [
        "/",
        "/srv/shellspan-workspaces/../etc",
        "/srv/shellspan-workspaces/project/",
        "/srv/shellspan-workspaces/project/child",
    ] {
        assert!(Policy {
            workspace: invalid.into(),
            mode: Mode::ReadOnly,
            strict_l3: None,
            network: None,
        }
        .validate()
        .is_err());
    }
    let policy = Policy {
        workspace: WORKSPACE.into(),
        mode: Mode::ReadOnly,
        strict_l3: None,
        network: None,
    };
    assert!(policy.contains(&format!("{WORKSPACE}/src")));
    assert!(!policy.contains(&format!("{WORKSPACE}/../another")));
    assert!(!policy.contains(&format!("{WORKSPACE}another")));
    assert_eq!(install_command("unknown-distro"), None);
}

#[test]
fn profile_identity_roundtrip_and_policy_roundtrip_invalidate_old_approval() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("db")).unwrap();
    let profile = profile(2222);
    db.insert_profile(&profile).unwrap();
    db.set_agent_sandbox_enabled(true).unwrap();
    set_policy(&db, &profile, Mode::WorkspaceWrite);
    let saved = db.profile_sandbox(&profile.id).unwrap();
    let mut changed = profile.clone();
    changed.jump_host_config = Some(
        r#"{"host":"jump.example","port":22,"username":"sandbox","authMethod":"password"}"#.into(),
    );
    db.update_profile(&profile.id, &changed).unwrap();
    db.update_profile(&profile.id, &profile).unwrap();
    assert_ne!(
        saved.binding,
        db.profile_sandbox(&profile.id).unwrap().binding
    );
    assert!(db
        .with_sandbox_dispatch(&profile.id, &saved.binding, || panic!("stale dispatch"))
        .is_err());
    let saved = db.profile_sandbox(&profile.id).unwrap();
    db.save_profile_sandbox(&profile.id, &saved.binding, None)
        .unwrap();
    set_policy(&db, &profile, Mode::WorkspaceWrite);
    assert_ne!(
        saved.binding,
        db.profile_sandbox(&profile.id).unwrap().binding
    );
    assert_eq!(
        db.save_profile_sandbox(&profile.id, &saved.binding, None)
            .unwrap_err(),
        "SANDBOX_POLICY_CHANGED"
    );
}

#[test]
fn remote_sandbox_policy_applies_independently_of_local_sandbox_toggle() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("db");
    let db = Database::open(&path).unwrap();
    let profile = profile(2222);
    db.insert_profile(&profile).unwrap();
    let target = AgentToolTargetNative::Remote {
        target_id: "remote".into(),
        session_id: "terminal".into(),
        profile_id: Some(profile.id.clone()),
        host: profile.host.clone(),
        port: profile.port,
        username: profile.username.clone(),
        root_path: Some(WORKSPACE.into()),
        local_root: None,
    };
    let known_hosts = temp.path().join("known_hosts");
    let unsandboxed = binding_for_target(&target, &db, &known_hosts)
        .unwrap()
        .unwrap();
    let args = json!({"command":"pwd"});
    assert!(!db.agent_sandbox_enabled().unwrap());
    guard_tool(Some(&unsandboxed), "exec_command", &args).unwrap();
    guard_tool(None, "exec_command", &args).unwrap();
    validate_session_requirement(Some(&unsandboxed), Some(false)).unwrap();
    unsandboxed.write(&db, &known_hosts, || ()).unwrap();

    set_policy(&db, &profile, Mode::WorkspaceWrite);
    assert_eq!(
        unsandboxed
            .write::<()>(&db, &known_hosts, || panic!(
                "ordinary command dispatched after policy change"
            ))
            .unwrap_err(),
        "SANDBOX_POLICY_CHANGED",
    );
    let binding = binding_for_target(&target, &db, &known_hosts)
        .unwrap()
        .unwrap();
    // Remote sandbox works directly from the connection's own policy even when
    // the local Agent sandbox toggle is off.
    guard_tool(Some(&binding), "exec_command", &args).unwrap();
    binding.check(&db, &known_hosts).unwrap();
    binding.write(&db, &known_hosts, || ()).unwrap();

    // Toggling the local Agent sandbox switch does not disrupt or alter the
    // saved remote connection policy.
    db.set_agent_sandbox_enabled(true).unwrap();
    let db = Database::open(&path).unwrap();
    guard_tool(Some(&binding), "exec_command", &args).unwrap();
    binding.check(&db, &known_hosts).unwrap();

    db.set_agent_sandbox_enabled(false).unwrap();
    binding.write(&db, &known_hosts, || ()).unwrap();
    assert_eq!(
        db.profile_sandbox(&profile.id).unwrap().policy,
        binding.state.policy
    );
}

#[test]
fn visible_ssh_dispatch_checks_saved_and_unsaved_targets_after_policy_change() {
    let temp = tempfile::tempdir().unwrap();
    let database = Database::open(&temp.path().join("db")).unwrap();
    let profile = profile(2222);
    database.insert_profile(&profile).unwrap();
    let target = AgentToolTargetNative::Remote {
        target_id: "remote".into(),
        session_id: "terminal".into(),
        profile_id: Some(profile.id.clone()),
        host: profile.host.clone(),
        port: profile.port,
        username: profile.username.clone(),
        root_path: None,
        local_root: None,
    };
    let mut unsaved = target.clone();
    if let AgentToolTargetNative::Remote { profile_id, .. } = &mut unsaved {
        *profile_id = None;
    }
    let known_hosts = temp.path().join("known_hosts");
    let binding = binding_for_target(&target, &database, &known_hosts)
        .unwrap()
        .unwrap();
    assert!(binding_for_target(&unsaved, &database, &known_hosts)
        .unwrap()
        .is_none());
    let saved_dispatch = VisibleTerminalDispatch {
        target: &target,
        binding: Some(&binding),
        database: &database,
        known_hosts: &known_hosts,
    };
    let unsaved_dispatch = VisibleTerminalDispatch {
        target: &unsaved,
        binding: None,
        database: &database,
        known_hosts: &known_hosts,
    };
    assert!(saved_dispatch.write(|| Ok(())).is_ok());
    assert!(unsaved_dispatch.write(|| Ok(())).is_ok());

    set_policy(&database, &profile, Mode::ReadOnly);
    assert_eq!(
        saved_dispatch
            .write::<()>(|| panic!("stale SSH input was admitted"))
            .unwrap_err(),
        "SANDBOX_POLICY_CHANGED"
    );
    assert_eq!(
        unsaved_dispatch
            .write::<()>(|| panic!("unbound SSH input was admitted"))
            .unwrap_err(),
        "SANDBOX_PROFILE_REQUIRED"
    );
}

#[test]
fn removed_policy_requires_a_new_session_even_after_reopening_database() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("db");
    let db = Database::open(&path).unwrap();
    let profile = profile(2222);
    db.insert_profile(&profile).unwrap();
    let target = AgentToolTargetNative::Remote {
        target_id: "remote".into(),
        session_id: "terminal".into(),
        profile_id: Some(profile.id.clone()),
        host: profile.host.clone(),
        port: profile.port,
        username: profile.username.clone(),
        root_path: Some(WORKSPACE.into()),
        local_root: None,
    };
    let known_hosts = temp.path().join("known_hosts");
    set_policy(&db, &profile, Mode::WorkspaceWrite);
    let configured = binding_for_target(&target, &db, &known_hosts).unwrap();
    validate_session_requirement(configured.as_ref(), Some(true)).unwrap();
    validate_session_requirement(configured.as_ref(), None).unwrap();
    assert!(validate_session_requirement(configured.as_ref(), Some(false)).is_err());

    db.save_profile_sandbox(&profile.id, &configured.unwrap().state.binding, None)
        .unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    let removed = binding_for_target(&target, &db, &known_hosts).unwrap();
    for existing in [Some(true), None] {
        assert!(validate_session_requirement(removed.as_ref(), existing)
            .unwrap_err()
            .starts_with("SANDBOX_SESSION_POLICY_CHANGED:"));
    }
    validate_session_requirement(removed.as_ref(), Some(false)).unwrap();
}

#[test]
#[ignore = "requires the loopback Linux SSH/Bubblewrap acceptance container"]
fn linux_ssh_bubblewrap_acceptance() {
    let scenario = std::env::var("SHELLSPAN_SANDBOX_FIXTURE_SCENARIO").unwrap();
    let profile = profile(
        std::env::var("SHELLSPAN_SANDBOX_FIXTURE_PORT")
            .unwrap()
            .parse()
            .unwrap(),
    );
    let connection = RemoteConnectionRequest {
        host: profile.host.clone(),
        port: profile.port,
        username: profile.username.clone(),
        auth_method: AuthMethod::Password,
        password: Some("shellspan-sandbox-e2e".into()),
        keychain_key_id: None,
        private_key_data: None,
        passphrase: None,
        identity_files: None,
        jump_host: None,
        transport_mode: crate::models::SshTransportMode::Builtin,
        openssh_alias: None,
        remote_helper_mode: crate::models::RemoteHelperMode::Off,
    };
    let (_trust, known_hosts) =
        crate::connection::trusted_known_hosts_fixture(&profile.host, profile.port);
    let report = |mode| {
        test_executor(
            connection.clone(),
            &Policy {
                mode,
                workspace: WORKSPACE.into(),
                strict_l3: None,
                network: None,
            },
            "sandbox-fixture".into(),
            &known_hosts,
            Arc::new(AtomicBool::new(false)),
        )
    };
    let diagnostic = report(Mode::WorkspaceWrite);
    assert_eq!(
        diagnostic.ssh.status,
        crate::models::ConnectionPreflightStatus::Passed
    );
    match scenario.as_str() {
        "missing" => {
            assert!(!diagnostic.passed);
            assert!(diagnostic.package_missing);
            assert_eq!(diagnostic.install_command, Some("apk add bubblewrap"));
        }
        "unavailable" => {
            assert!(!diagnostic.passed);
            assert!(!diagnostic.package_missing);
            assert!(
                diagnostic.steps.contains(&(
                    "sandboxStart",
                    crate::models::ConnectionPreflightStepStatus::Failed
                )),
                "{:?}",
                diagnostic.steps
            );
        }
        "available" => assert!(diagnostic.passed, "{:?}", diagnostic.steps),
        _ => panic!("unrecognized acceptance scenario"),
    }

    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("db")).unwrap();
    db.insert_profile(&profile).unwrap();
    db.set_agent_sandbox_enabled(true).unwrap();
    set_policy(&db, &profile, Mode::WorkspaceWrite);
    let credentials = CredentialManager::in_memory_for_tests();
    credentials
        .store_profile_password(&profile.id, connection.password.as_deref().unwrap())
        .unwrap();
    let sessions = SessionManager::default();
    // A real authenticated transport establishes the fixture's connected
    // identity. Agent dispatches open independently authenticated channels.
    let manual = crate::execution::open_ssh_execution_session(&connection, &known_hosts).unwrap();
    assert!(manual.target.authenticated());
    if scenario == "available" {
        use crate::models::{ConnectionPreflightStepId as Step, ConnectionPreflightStepStatus};
        use ssh2::{HostKeyType, KnownHostFileKind, KnownHostKeyFormat};
        let (key, kind) = manual.target.host_key().unwrap();
        let format = match kind {
            HostKeyType::Ed25519 => KnownHostKeyFormat::Ed25519,
            HostKeyType::Ecdsa256 => KnownHostKeyFormat::Ecdsa256,
            HostKeyType::Rsa => KnownHostKeyFormat::SshRsa,
            other => panic!("Unexpected fixture host key: {other:?}"),
        };
        let mut keys = manual.target.known_hosts().unwrap();
        keys.read_file(&known_hosts, KnownHostFileKind::OpenSSH)
            .unwrap();
        keys.add(
            "127.0.0.1",
            key,
            "isolated target inside the forwarding fixture",
            format,
        )
        .unwrap();
        keys.write_file(&known_hosts, KnownHostFileKind::OpenSSH)
            .unwrap();
        let mut via_jump = connection.clone();
        via_jump.port = 22;
        via_jump.jump_host = Some(crate::models::JumpHostConfig {
            host: connection.host.clone(),
            port: connection.port,
            username: connection.username.clone(),
            auth_method: connection.auth_method,
            password: connection.password.clone(),
            keychain_key_id: None,
            private_key_data: None,
            passphrase: None,
        });
        let jumped = test_executor(
            via_jump,
            &Policy {
                mode: Mode::ReadOnly,
                workspace: WORKSPACE.into(),
                strict_l3: None,
                network: None,
            },
            "sandbox-jump-fixture".into(),
            &known_hosts,
            Arc::new(AtomicBool::new(false)),
        );
        assert!(jumped.passed, "{:?}; {:?}", jumped.ssh.steps, jumped.steps);
        for step in [
            Step::JumpHostKey,
            Step::JumpAuthentication,
            Step::JumpTunnel,
            Step::HostKey,
            Step::Authentication,
        ] {
            assert!(jumped
                .ssh
                .steps
                .iter()
                .any(|entry| entry.id == step
                    && entry.status == ConnectionPreflightStepStatus::Passed));
        }
    }
    let (sender, manual_input) = crossbeam_channel::unbounded();
    sessions
        .insert(
            "fixture-terminal".into(),
            ManagedSession {
                sender: SessionCommandSender::Event(sender),
                waker: None,
                output_state_sender: None,
                status: StatusEvent {
                    session_id: "fixture-terminal".into(),
                    status: SessionStatus::Connected,
                    message: None,
                },
                output_ready: Arc::new(AtomicBool::new(true)),
                output_paused: Arc::new(AtomicBool::new(false)),
                terminal_kind: SessionTerminalKind::Remote,
                identity: SessionIdentity {
                    title: profile.name.clone(),
                    host: profile.host.clone(),
                    port: profile.port,
                    username: profile.username.clone(),
                },
            },
        )
        .unwrap();
    let target = AgentSessionTarget {
        kind: "remote".into(),
        target_id: "fixture-target".into(),
        session_id: "fixture-terminal".into(),
        profile_id: Some(profile.id.clone()),
        host: Some(profile.host.clone()),
        port: Some(profile.port),
        username: Some(profile.username.clone()),
        label: None,
        cwd: None,
        root_path: Some(WORKSPACE.into()),
        local_root: Some(temp.path().to_str().unwrap().into()),
        source_root: None,
        remote_sandbox_required: Some(true),
        local_sandbox_required: None,
    };
    let data_root = temp.path().join("runtime");
    std::fs::create_dir(&data_root).unwrap();
    let engine = Arc::new(NativeToolEngine::default());
    engine
        .configure_terminal_submission_root(&data_root)
        .unwrap();
    let adapter = NativeToolAdapter::from_services(
        NativeToolServices {
            sessions,
            database: db.clone(),
            credentials,
            known_hosts_path: known_hosts.clone(),
            data_root,
        },
        engine,
    )
    .unwrap();
    let prepare_on = |execution_surface, name: &str, arguments: Value| {
        adapter.prepare(NativeToolRequest {
            session_id: "fixture-agent".into(),
            task_id: "fixture-task".into(),
            goal: "Verify the sandbox".into(),
            success_criteria: vec!["Observe SSH and file results".into()],
            turn_id: "fixture-turn".into(),
            step_id: "fixture-step".into(),
            request_id: "fixture-request".into(),
            target: target.clone(),
            scratch_target: target.clone(),
            permission_mode: AgentSessionPermissionMode::RequestApproval,
            execution_surface,
            model_call: ModelToolCall {
                call_id: format!("fixture-{}", uuid::Uuid::new_v4().simple()),
                provider_call_id: None,
                name: name.into(),
                arguments,
            },
        })
    };
    let prepare =
        |name: &str, arguments: Value| prepare_on(AgentExecutionSurface::Direct, name, arguments);
    let cmd = |command: &str| {
        prepare(
            "run_terminal_command",
            json!({"command":command,"explanation":"Verify isolated execution"}),
        )
    };
    let run = |name: &str, arguments: Value| {
        let call = prepare(name, arguments).unwrap();
        assert!(call.requires_approval);
        adapter
            .execute(&call.token, true, CancellationToken::new())
            .unwrap()
    };
    let command = |command: &str| {
        run(
            "run_terminal_command",
            json!({"command":command,"explanation":"Verify isolated execution"}),
        )
    };

    let ordinary = manual.target.sftp().unwrap();
    assert!(
        ordinary.lstat(Path::new(OUTSIDE)).is_ok(),
        "manual SFTP must retain host visibility"
    );
    assert_eq!(
        prepare_on(
            AgentExecutionSurface::BoundTerminal,
            "run_terminal_command",
            json!({"command":"pwd","explanation":"Verify the selected execution surface"}),
        )
        .err()
        .as_deref(),
        Some(DIRECT_REQUIRED),
    );
    assert!(adapter
        .execute(
            &cmd("printf unapproved").unwrap().token,
            false,
            CancellationToken::new()
        )
        .is_err());
    if scenario != "available" {
        let failure = command("printf forbidden > forbidden.txt");
        assert_eq!(
            failure.status,
            AgentToolResultStatus::Failed,
            "{}",
            failure.summary
        );
        assert_eq!(failure.data.unwrap()["started"], false);
        assert!(ordinary
            .lstat(Path::new(&format!("{WORKSPACE}/forbidden.txt")))
            .is_err());
        let reading = prepare("read_file", json!({"path":"seed.txt","encoding":"utf8"})).unwrap();
        assert!(adapter
            .execute(&reading.token, true, CancellationToken::new())
            .unwrap_err()
            .contains("SANDBOX_"));
        return;
    }

    let result = command("test ! -e /var/lib/shellspan-sandbox/outside-probe && printf accepted > command.txt && cat command.txt");
    assert_eq!(
        result.status,
        AgentToolResultStatus::Completed,
        "{}",
        result.summary
    );
    let data = result.data.unwrap();
    assert_eq!(data["stdout"], "accepted");
    assert_eq!(data["terminationConfirmed"], true);
    assert_eq!(data["exitCode"], 0);
    assert!(
        manual_input.try_recv().is_err(),
        "Agent must not send text to the PTY"
    );

    let nonce = format!("files-{}.txt", uuid::Uuid::new_v4().simple());
    let written = run(
        "write_file",
        json!({"path":nonce,"content":"through SFTP","precondition":{"mustNotExist":true}}),
    );
    assert_eq!(
        written.status,
        AgentToolResultStatus::Completed,
        "{}",
        written.summary
    );
    let read = run("read_file", json!({"path":nonce,"encoding":"utf8"}));
    assert_eq!(
        read.status,
        AgentToolResultStatus::Completed,
        "{}",
        read.summary
    );
    assert!(read.data.unwrap().to_string().contains("through SFTP"));
    let search = run(
        "search_text",
        json!({"path":".","query":"through SFTP","mode":"content"}),
    );
    assert_eq!(
        search.status,
        AgentToolResultStatus::Completed,
        "{}",
        search.summary
    );
    assert!(search.data.unwrap().to_string().contains(&nonce));
    let before = hex::encode(Sha256::digest(b"through SFTP"));
    let patch = diffy::create_patch("through SFTP", "patched over SFTP\n").to_string();
    let patched = run(
        "apply_patch",
        json!({"patch":patch,"preconditions":[{"path":nonce,"sha256":before}]}),
    );
    assert_eq!(
        patched.status,
        AgentToolResultStatus::Completed,
        "{}",
        patched.summary
    );
    let digest = hex::encode(Sha256::digest(b"patched over SFTP\n"));
    let copy = run(
        "transfer_file",
        json!({"direction":"download","sourcePath":nonce,"destinationPath":"download.txt","overwrite":false,"expectedSha256":digest}),
    );
    assert_eq!(
        copy.status,
        AgentToolResultStatus::Completed,
        "{}",
        copy.summary
    );
    assert_eq!(
        std::fs::read(temp.path().join("download.txt")).unwrap(),
        b"patched over SFTP\n"
    );
    let refs = adapter.list_file_references(
        crate::agent_runtime::file_references::FileReferenceRequest {
            target: target.clone(),
            expected_scope: None,
            query: nonce.clone(),
            cancellation: CancellationToken::new(),
            deadline: Instant::now() + Duration::from_secs(10),
        },
    );
    assert!(
        refs.entries.iter().any(|entry| entry.path == nonce),
        "{refs:?}"
    );
    let skill = command("mkdir -p .agents/skills/fixture && printf '%s\\n' '---' 'name: fixture' 'description: Sandbox verification' '---' 'Inside sandbox' > .agents/skills/fixture/SKILL.md");
    assert_eq!(
        skill.status,
        AgentToolResultStatus::Completed,
        "{}",
        skill.summary
    );
    let skills = adapter.read_skills(crate::agent_runtime::skill_runtime::SkillReadRequest {
        target: target.clone(),
        expected_scope: None,
        cancellation: CancellationToken::new(),
    });
    assert!(
        skills
            .definitions
            .iter()
            .any(|definition| definition.instructions == "Inside sandbox\n"),
        "{skills:?}"
    );
    let absolute = prepare("read_file", json!({"path":OUTSIDE,"encoding":"utf8"}));
    if let Ok(call) = absolute {
        assert!(adapter
            .execute(&call.token, true, CancellationToken::new())
            .is_err());
    }
    for tool in [
        "write_terminal_input",
        "wait_process",
        "call_mcp_tool",
        "inspect_host",
    ] {
        assert!(prepare(tool, json!({}))
            .err()
            .unwrap()
            .contains("SANDBOX_TOOL_UNAVAILABLE"));
    }
    let stale = cmd("printf stale > stale.txt").unwrap();
    set_policy(&db, &profile, Mode::ReadOnly);
    assert!(adapter
        .execute(&stale.token, true, CancellationToken::new())
        .unwrap_err()
        .contains("SANDBOX_POLICY_CHANGED"));
    assert!(ordinary
        .lstat(Path::new(&format!("{WORKSPACE}/stale.txt")))
        .is_err());
    assert!(report(Mode::ReadOnly).passed);
    let read_only = command("cat seed.txt; ! (printf forbidden > blocked.txt)");
    assert_eq!(
        read_only.status,
        AgentToolResultStatus::Completed,
        "{}",
        read_only.summary
    );
    assert_eq!(read_only.data.unwrap()["stdout"], "inside workspace\n");
    assert!(prepare("write_file", json!({"path":"blocked.txt"}))
        .err()
        .unwrap()
        .contains("SANDBOX_READ_ONLY"));
    assert!(ordinary
        .lstat(Path::new(&format!("{WORKSPACE}/blocked.txt")))
        .is_err());

    let forced = cmd("sleep 20").unwrap();
    let cancel = CancellationToken::new();
    std::thread::scope(|scope| {
        let cancel_worker = cancel.clone();
        scope.spawn(move || {
            std::thread::sleep(Duration::from_secs(3));
            cancel_worker.cancel();
        });
        let result = adapter.execute(&forced.token, true, cancel).unwrap();
        assert_eq!(
            result.status,
            AgentToolResultStatus::Cancelled,
            "{}",
            result.summary
        );
        assert_eq!(result.data.unwrap()["terminationConfirmed"], true);
    });
}

#[test]
fn verify_cache_tracks_digest_expiry_and_invalidation() {
    let mut cache = VerifyCache::default();
    let start = Instant::now();
    let ttl = Duration::from_secs(60);

    assert!(!cache.is_valid("profile-a", "digest-1", start));
    cache.record("profile-a", "digest-1", start, ttl);
    assert!(cache.is_valid("profile-a", "digest-1", start + Duration::from_secs(30)));
    // Digest change misses immediately.
    assert!(!cache.is_valid("profile-a", "digest-2", start + Duration::from_secs(30)));
    // Expiry invalidates the entry.
    assert!(!cache.is_valid("profile-a", "digest-1", start + Duration::from_secs(60)));

    cache.record("profile-a", "digest-2", start, ttl);
    cache.record("profile-b", "digest-b", start, ttl);
    cache.invalidate_profile("profile-a");
    assert!(!cache.is_valid("profile-a", "digest-2", start));
    assert!(cache.is_valid("profile-b", "digest-b", start));
}

#[test]
fn client_read_only_policy_validation_and_tool_guard() {
    let valid = Policy {
        mode: Mode::ClientReadOnly,
        workspace: "/var/log/nginx".into(),
        strict_l3: None,
        network: None,
    };
    assert!(valid.validate().is_ok());
    assert!(valid.contains("/var/log/nginx"));
    assert!(valid.contains("/var/log/nginx/access.log"));
    assert!(!valid.contains("/var/log/other"));
    assert!(!valid.contains("/var/log/nginx/../shadow"));

    for invalid in ["", "var/log", "/var/log/", "/var/../etc", "/var/log\\bad"] {
        let bad = Policy {
            mode: Mode::ClientReadOnly,
            workspace: invalid.into(),
            strict_l3: None,
            network: None,
        };
        assert!(bad.validate().is_err(), "expected {invalid:?} to fail");
    }

    let binding = Binding {
        profile_id: "profile-l1".into(),
        state: ProfileSandbox {
            binding: "rev-1".into(),
            policy: Some(valid),
            host: "example.internal".into(),
            port: 22,
            username: "ops".into(),
            was_configured: true,
        },
        digest: "digest-1".into(),
    };
    for allowed in [
        "read_file",
        "list_directory",
        "search_text",
        "inspect_host",
        "inspect_service",
        "query_logs",
        "diagnose_endpoint",
    ] {
        assert!(
            guard_tool(Some(&binding), allowed, &json!({})).is_ok(),
            "expected {allowed} to be allowed in L1 clientReadOnly"
        );
    }
    assert!(guard_tool(
        Some(&binding),
        "transfer_file",
        &json!({"direction": "download"})
    )
    .is_ok());
    assert!(guard_tool(
        Some(&binding),
        "transfer_file",
        &json!({"direction": "upload"})
    )
    .unwrap_err()
    .contains("SANDBOX_READ_ONLY"));
    for write_tool in ["write_file", "edit_file", "apply_patch"] {
        assert!(guard_tool(Some(&binding), write_tool, &json!({}))
            .unwrap_err()
            .contains("SANDBOX_READ_ONLY"));
    }
    for shell_tool in ["run_terminal_command", "exec_command"] {
        assert!(guard_tool(Some(&binding), shell_tool, &json!({}))
            .unwrap_err()
            .contains("SANDBOX_TOOL_UNAVAILABLE"));
        assert!(guard_tool(
            Some(&binding),
            shell_tool,
            &json!({"command": "rm -rf /tmp/x"})
        )
        .unwrap_err()
        .contains("SANDBOX_TOOL_UNAVAILABLE"));
        assert!(guard_tool(
            Some(&binding),
            shell_tool,
            &json!({"command": "systemctl status nginx --no-pager"})
        )
        .is_ok());
    }
}

#[test]
fn bubblewrap_deployment_script_contains_subsystem_and_workspace() {
    let policy = Policy {
        mode: Mode::WorkspaceWrite,
        workspace: "/srv/shellspan-workspaces/staging".into(),
        strict_l3: Some(true),
        network: None,
    };
    let script = deployment_script(&policy, Some("dnf install bubblewrap"));
    assert!(script.starts_with("#!/usr/bin/env sh\nset -eu\n"));
    assert!(script.contains("dnf install bubblewrap"));
    assert!(script.contains("/srv/shellspan-workspaces/staging"));
    assert!(script.contains("Subsystem shellspan-bwrap-v1 /usr/local/libexec/shellspan-bwrap-v1"));
    assert!(script
        .contains("base64 -d <<'SHELLSPAN_BWRAP_EOF' > /usr/local/libexec/shellspan-bwrap-v1"));
    assert!(script.contains("SHELLSPAN_BWRAP_EOF"));
    assert!(script.contains("rc-service sshd reload"));
    assert!(script.contains("/var/lib/shellspan-sandbox/outside-probe"));
    assert!(script.contains("nodev,nosuid"));
}

#[test]
fn parse_deploy_probe_and_list_profile_sandbox_modes_work() {
    let root_probe = parse_deploy_probe_output("UID=0\nSUDO=0\nPKG=apt-get\n");
    assert!(root_probe.is_root);
    assert!(!root_probe.sudo_noninteractive);
    assert!(root_probe
        .install_command
        .unwrap()
        .contains("DEBIAN_FRONTEND=noninteractive"));

    let sudo_probe = parse_deploy_probe_output("UID=1000\nSUDO=1\nPKG=dnf\n");
    assert!(!sudo_probe.is_root);
    assert!(sudo_probe.sudo_noninteractive);
    assert_eq!(
        sudo_probe.install_command,
        Some("dnf install -y bubblewrap python3 libseccomp")
    );

    let unpriv_probe = parse_deploy_probe_output("UID=1000\nSUDO=0\nPKG=apk\n");
    assert!(!unpriv_probe.is_root);
    assert!(!unpriv_probe.sudo_noninteractive);

    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("db")).unwrap();
    let row = profile(22);
    db.insert_profile(&row).unwrap();
    assert!(db.list_profile_sandbox_modes().unwrap().is_empty());
    set_policy(&db, &row, Mode::WorkspaceWrite);
    let modes = db.list_profile_sandbox_modes().unwrap();
    assert_eq!(modes.get(&row.id), Some(&Mode::WorkspaceWrite));
}

#[test]
fn staged_deploy_script_path_validation_and_output_parsing_enforce_strict_boundary() {
    assert!(is_valid_staged_script_path(
        "/tmp/shellspan-sandbox-setup.aB3x9K"
    ));
    assert!(is_valid_staged_script_path(
        "/tmp/shellspan-sandbox-setup.0123456789_ab-CD"
    ));
    for unsafe_path in [
        "",
        "/tmp/shellspan-sandbox-setup.",
        "/tmp/shellspan-sandbox-setup.short",
        "/tmp/shellspan-sandbox-setup.aB3x9K;rm -rf /",
        "/tmp/shellspan-sandbox-setup.aB3x9K$(id)",
        "/tmp/shellspan-sandbox-setup.aB3x9K/sub",
        "/tmp/shellspan-sandbox-setup.../../etc/passwd",
        "/var/tmp/shellspan-sandbox-setup.aB3x9K",
        "/tmp/shellspan-sandbox-setup.with space",
        "/tmp/shellspan-sandbox-setup.012345678901234567890123456789012",
    ] {
        assert!(
            !is_valid_staged_script_path(unsafe_path),
            "expected invalid staged path: {unsafe_path:?}"
        );
        assert!(format_staged_deploy_command(unsafe_path, true).is_err());
    }

    assert_eq!(
        format_staged_deploy_command("/tmp/shellspan-sandbox-setup.aB3x9K", true).unwrap(),
        "sudo sh /tmp/shellspan-sandbox-setup.aB3x9K"
    );
    assert_eq!(
        format_staged_deploy_command("/tmp/shellspan-sandbox-setup.aB3x9K", false).unwrap(),
        "sh /tmp/shellspan-sandbox-setup.aB3x9K"
    );
    assert_eq!(
        format_staged_su_command("/tmp/shellspan-sandbox-setup.aB3x9K").unwrap(),
        "su - root -c 'sh /tmp/shellspan-sandbox-setup.aB3x9K'"
    );
    assert!(format_staged_su_command("/tmp/other;whoami").is_err());

    assert!(parse_stage_sudo_binary(
        "PATH=/tmp/shellspan-sandbox-setup.Ab12Cd\nUID=1000\nSUDO_BIN=1\n"
    ));
    assert!(!parse_stage_sudo_binary(
        "PATH=/tmp/shellspan-sandbox-setup.Ab12Cd\nUID=1000\nSUDO_BIN=0\n"
    ));
    assert!(parse_stage_sudo_binary(
        "PATH=/tmp/shellspan-sandbox-setup.Ab12Cd\nUID=1000\n"
    ));

    assert_eq!(
        build_staged_deploy_commands("/tmp/shellspan-sandbox-setup.aB3x9K", false, false).unwrap(),
        ("sh /tmp/shellspan-sandbox-setup.aB3x9K".to_owned(), None)
    );
    assert_eq!(
        build_staged_deploy_commands("/tmp/shellspan-sandbox-setup.aB3x9K", true, true).unwrap(),
        (
            "sudo sh /tmp/shellspan-sandbox-setup.aB3x9K".to_owned(),
            Some("su - root -c 'sh /tmp/shellspan-sandbox-setup.aB3x9K'".to_owned()),
        )
    );
    assert_eq!(
        build_staged_deploy_commands("/tmp/shellspan-sandbox-setup.aB3x9K", true, false).unwrap(),
        (
            "su - root -c 'sh /tmp/shellspan-sandbox-setup.aB3x9K'".to_owned(),
            None,
        )
    );

    assert_eq!(
        parse_stage_deploy_script_output(
            "motd banner\nPATH=/tmp/shellspan-sandbox-setup.Ab12Cd\nUID=1000\n"
        ),
        Some(("/tmp/shellspan-sandbox-setup.Ab12Cd".to_owned(), true))
    );
    assert_eq!(
        parse_stage_deploy_script_output("PATH=/tmp/shellspan-sandbox-setup.Ab12Cd\nUID=0\n"),
        Some(("/tmp/shellspan-sandbox-setup.Ab12Cd".to_owned(), false))
    );
    assert_eq!(
        parse_stage_deploy_script_output("PATH=/tmp/shellspan-sandbox-setup.Ab12Cd\n"),
        Some(("/tmp/shellspan-sandbox-setup.Ab12Cd".to_owned(), true))
    );
    assert_eq!(
        parse_stage_deploy_script_output("PATH=/tmp/other;whoami\nUID=1000\n"),
        None
    );
    assert_eq!(parse_stage_deploy_script_output("UID=0\n"), None);
}

#[test]
fn guarded_ops_and_lightweight_sandbox_policies_validate_and_preserve_legacy_l3() {
    // Legacy JSON without strictL3 defaults to strict L3.
    let legacy: Policy = serde_json::from_str(
        r#"{"mode":"workspaceWrite","workspace":"/srv/shellspan-workspaces/app"}"#,
    )
    .unwrap();
    assert!(legacy.is_strict_l3());
    assert!(legacy.uses_l3_subsystem());
    assert!(!legacy.uses_lightweight_bwrap());
    assert!(legacy.validate().is_ok());

    // GuardedOps allows empty or arbitrary absolute paths and blocks traversal.
    let guarded = Policy {
        mode: Mode::GuardedOps,
        workspace: String::new(),
        strict_l3: None,
        network: None,
    };
    assert!(guarded.validate().is_ok());
    assert!(!guarded.is_strict_l3());
    assert!(guarded.contains("/etc/nginx/nginx.conf"));
    assert!(!guarded.contains("/etc/../shadow"));

    let guarded_bad = Policy {
        mode: Mode::GuardedOps,
        workspace: "/etc/../shadow".into(),
        strict_l3: None,
        network: None,
    };
    assert!(guarded_bad.validate().is_err());

    // Lightweight WorkspaceWrite accepts arbitrary non-root paths and domain allowlists.
    let lightweight = Policy {
        mode: Mode::WorkspaceWrite,
        workspace: "/opt/apps/order-api".into(),
        strict_l3: Some(false),
        network: Some(RemoteNetworkPolicy {
            mode: RemoteNetworkMode::Allowlist,
            include_dev_registries: true,
            custom_domains: vec!["git.corp.internal".into(), "*.npmmirror.com".into()],
        }),
    };
    assert!(lightweight.validate().is_ok());
    assert!(lightweight.uses_lightweight_bwrap());
    assert!(!lightweight.uses_l3_subsystem());
    let effective = lightweight.effective_network_policy();
    assert!(effective.allows_host("github.com"));
    assert!(effective.allows_host("git.corp.internal"));
    assert!(effective.allows_host("registry.npmmirror.com"));
    assert!(!effective.allows_host("evil.example.com"));

    // Lightweight WorkspaceWrite rejects "/" root and invalid domain rules.
    assert!(Policy {
        mode: Mode::WorkspaceWrite,
        workspace: "/".into(),
        strict_l3: Some(false),
        network: None,
    }
    .validate()
    .is_err());
    assert!(Policy {
        mode: Mode::WorkspaceWrite,
        workspace: "/opt/apps/order-api".into(),
        strict_l3: Some(false),
        network: Some(RemoteNetworkPolicy {
            mode: RemoteNetworkMode::Allowlist,
            include_dev_registries: false,
            custom_domains: vec!["*.com".into()],
        }),
    }
    .validate()
    .is_err());
}

#[test]
fn append_profile_sandbox_domain_updates_lightweight_policy_and_rejects_strict_l3() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("db")).unwrap();
    let row = profile(2222);
    db.insert_profile(&row).unwrap();

    // Strict L3 refuses dynamic domain allowlisting.
    set_policy(&db, &row, Mode::WorkspaceWrite);
    assert!(db
        .append_profile_sandbox_domain(&row.id, "mirrors.aliyun.com")
        .unwrap_err()
        .contains("SANDBOX_STRICT_LOCKED"));

    // Lightweight sandbox accepts dynamic domain allowlisting and deduplicates.
    let saved = db.profile_sandbox(&row.id).unwrap();
    db.save_profile_sandbox(
        &row.id,
        &saved.binding,
        Some(Policy {
            mode: Mode::WorkspaceWrite,
            workspace: "/opt/apps/billing".into(),
            strict_l3: Some(false),
            network: Some(RemoteNetworkPolicy {
                mode: RemoteNetworkMode::Blocked,
                include_dev_registries: true,
                custom_domains: Vec::new(),
            }),
        }),
    )
    .unwrap();

    let updated = db
        .append_profile_sandbox_domain(&row.id, "  Mirrors.Aliyun.com. ")
        .unwrap();
    let policy = updated.policy.unwrap();
    let net = policy.network.unwrap();
    assert_eq!(net.mode, RemoteNetworkMode::Allowlist);
    assert!(net.include_dev_registries);
    assert_eq!(net.custom_domains, vec!["mirrors.aliyun.com"]);

    let deduped = db
        .append_profile_sandbox_domain(&row.id, "mirrors.aliyun.com")
        .unwrap();
    assert_eq!(
        deduped.policy.unwrap().network.unwrap().custom_domains,
        vec!["mirrors.aliyun.com"]
    );
}

#[test]
fn sandbox_failure_reason_wire_decoding_and_profile_username_serialization() {
    let all = [
        (
            "rootAccountUnsupported",
            SandboxFailureReason::RootAccountUnsupported,
        ),
        (
            "invalidWorkspacePath",
            SandboxFailureReason::InvalidWorkspacePath,
        ),
        (
            "untrustedDeployDirs",
            SandboxFailureReason::UntrustedDeployDirs,
        ),
        (
            "workspaceNotDedicatedMount",
            SandboxFailureReason::WorkspaceNotDedicatedMount,
        ),
        (
            "workspaceMountOptionsInvalid",
            SandboxFailureReason::WorkspaceMountOptionsInvalid,
        ),
        (
            "outsideWitnessMissing",
            SandboxFailureReason::OutsideWitnessMissing,
        ),
        ("rootfsIncomplete", SandboxFailureReason::RootfsIncomplete),
        (
            "seccompUnavailable",
            SandboxFailureReason::SeccompUnavailable,
        ),
        (
            "userNamespaceUnavailable",
            SandboxFailureReason::UserNamespaceUnavailable,
        ),
        ("executorOutdated", SandboxFailureReason::ExecutorOutdated),
        (
            "sandboxLaunchFailed",
            SandboxFailureReason::SandboxLaunchFailed,
        ),
    ];
    for (wire, expected) in all {
        assert_eq!(SandboxFailureReason::from_wire(wire), Some(expected));
        assert_eq!(serde_json::to_value(expected).unwrap(), json!(wire));
    }
    assert_eq!(SandboxFailureReason::from_wire("unknownReason"), None);

    assert_eq!(
        fallback_l3_failure_reason("root", false),
        SandboxFailureReason::RootAccountUnsupported
    );
    assert_eq!(
        fallback_l3_failure_reason("admin", false),
        SandboxFailureReason::ExecutorOutdated
    );
    assert_eq!(
        fallback_l3_failure_reason("admin", true),
        SandboxFailureReason::SandboxLaunchFailed
    );

    let legacy_executor: Reply = serde_json::from_str(
        r#"{"type":"executor","version":1,"linux":true,"bubblewrap":"available","packageManager":null,"pidNamespace":"pid:[1]","netNamespace":"net:[2]"}"#,
    )
    .unwrap();
    match legacy_executor {
        Reply::Executor { diagnostics, .. } => assert!(!diagnostics),
        other => panic!("unexpected reply: {other:?}"),
    }

    let modern_executor: Reply = serde_json::from_str(
        r#"{"type":"executor","version":1,"linux":true,"bubblewrap":"available","diagnostics":true,"packageManager":null,"pidNamespace":"pid:[1]","netNamespace":"net:[2]"}"#,
    )
    .unwrap();
    match modern_executor {
        Reply::Executor { diagnostics, .. } => assert!(diagnostics),
        other => panic!("unexpected reply: {other:?}"),
    }

    let legacy_probe: Reply =
        serde_json::from_str(r#"{"type":"probe","passed":["sandboxStart"]}"#).unwrap();
    match legacy_probe {
        Reply::Probe { passed, reason } => {
            assert_eq!(passed, vec!["sandboxStart"]);
            assert!(reason.is_none());
        }
        other => panic!("unexpected reply: {other:?}"),
    }

    let diagnostic_probe: Reply =
        serde_json::from_str(r#"{"type":"probe","passed":[],"reason":"rootfsIncomplete"}"#)
            .unwrap();
    match diagnostic_probe {
        Reply::Probe { passed, reason } => {
            assert!(passed.is_empty());
            assert_eq!(reason.as_deref(), Some("rootfsIncomplete"));
        }
        other => panic!("unexpected reply: {other:?}"),
    }

    let serialized = serde_json::to_value(ProfileSandbox {
        binding: "rev-1".into(),
        policy: None,
        host: "10.0.0.1".into(),
        port: 22,
        username: "root".into(),
        was_configured: false,
    })
    .unwrap();
    assert_eq!(serialized["username"], json!("root"));
    assert!(serialized.get("host").is_none());
    assert!(serialized.get("port").is_none());
    assert!(serialized.get("wasConfigured").is_none());
}

#[test]
fn bwrap_executor_script_parses_and_classifies_diagnostics_in_python() {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let validator = r#"
import ast, importlib.machinery, importlib.util, os, sys, tempfile, types

src = sys.stdin.read()
ast.parse(src, filename='shellspan-bwrap-v1')

if 'resource' not in sys.modules:
    try:
        import resource  # noqa: F401
    except ImportError:
        sys.modules['resource'] = types.SimpleNamespace()

with tempfile.TemporaryDirectory() as tmp:
    script_path = os.path.join(tmp, 'shellspan_bwrap_v1.py')
    with open(script_path, 'w', encoding='utf-8') as fh:
        fh.write(src)
    spec = importlib.util.spec_from_file_location('shellspan_bwrap_v1', script_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    assert mod.classify_bwrap_stderr(b'bwrap: No permissions to creating new namespace') == 'userNamespaceUnavailable'
    assert mod.classify_bwrap_stderr(b'bwrap: execvp /usr/bin/python3: No such file or directory') == 'sandboxLaunchFailed'

    inspect_replies = []
    mod.read_request = lambda: {'type': 'inspect'}
    mod.reply = lambda **msg: inspect_replies.append(msg)
    mod.run()
    assert len(inspect_replies) == 1
    assert inspect_replies[0]['type'] == 'executor'
    assert inspect_replies[0]['version'] == 1
    assert inspect_replies[0]['diagnostics'] is True

    empty_rootfs = os.path.join(tmp, 'empty-rootfs')
    os.mkdir(empty_rootfs)
    try:
        mod.validate_rootfs(empty_rootfs)
    except mod.DiagnosticError as err:
        assert err.code == 'rootfsIncomplete', err.code
    else:
        raise AssertionError('expected rootfsIncomplete for empty rootfs')
"#;

    let mut child = Command::new("python3")
        .args(["-c", validator])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("python3 required to validate shellspan-bwrap-v1");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(BWRAP_EXECUTOR_SCRIPT.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "shellspan-bwrap-v1 validation failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}
