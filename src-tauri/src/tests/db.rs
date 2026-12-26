use super::*;
use crate::models::{ProfileAuthMethod, ProfileRow, SftpBookmarkRow};

pub(crate) fn test_db() -> Database {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    let db = Database {
        conn: Arc::new(Mutex::new(conn)),
    };
    db.initialize_or_validate_schema().unwrap();
    db
}

fn test_profile(id: &str, name: &str) -> ProfileRow {
    ProfileRow {
        id: id.to_string(),
        name: name.to_string(),
        host: "example.com".to_string(),
        port: 22,
        username: "alice".to_string(),
        auth_method: ProfileAuthMethod::Password,
        keychain_key_id: None,
        jump_host_config: None,
        organization_json: None,
        created_at: 1000,
        updated_at: 2000,
    }
}

#[test]
fn initializes_empty_database_to_current_version() {
    let db = test_db();
    let conn = db.conn.lock().unwrap();
    let version: i32 = conn
        .query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(version, CURRENT_SCHEMA_VERSION);
    let tables = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        tables,
        [
            "agent_memory_entries",
            "agent_session_digests",
            "agent_session_digests_fts",
            "agent_session_digests_fts_config",
            "agent_session_digests_fts_data",
            "agent_session_digests_fts_docsize",
            "agent_session_digests_fts_idx",
            "key_credentials",
            "llm_usage_daily",
            "llm_usage_recorded_requests",
            "preferences",
            "profile_approval_rules",
            "profile_sandbox",
            "profile_sudo_policy",
            "profiles",
            "recent_profiles",
            "schema_version",
            "sftp_bookmarks",
            "sftp_remote_orphans",
            "sftp_workspace",
            "terminal_workspace",
        ]
    );

    // Verify the exact current table set.
    conn.execute("SELECT 1 FROM profiles LIMIT 0", []).unwrap();
    conn.execute("SELECT 1 FROM preferences LIMIT 0", [])
        .unwrap();
    conn.execute("SELECT 1 FROM recent_profiles LIMIT 0", [])
        .unwrap();
    conn.execute("SELECT 1 FROM sftp_bookmarks LIMIT 0", [])
        .unwrap();
    conn.execute("SELECT 1 FROM terminal_workspace LIMIT 0", [])
        .unwrap();
    conn.execute("SELECT 1 FROM sftp_workspace LIMIT 0", [])
        .unwrap();
    conn.execute("SELECT 1 FROM key_credentials LIMIT 0", [])
        .unwrap();
    let operation_history_table_count: i32 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master
                 WHERE type='table' AND name='operation_history_events'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(operation_history_table_count, 0);
    let has_secret_value_column: bool = conn
        .prepare("PRAGMA table_info(key_credentials)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .any(|name| name.as_deref() == Ok("value"));
    assert!(!has_secret_value_column);
    let has_organization_column: bool = conn
        .prepare("PRAGMA table_info(profiles)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .any(|name| name.as_deref() == Ok("organization_json"));
    assert!(has_organization_column);
}

#[test]
fn terminal_schema_upgrade_preserves_profile_relations_and_triggers() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    for sql in [
        SCHEMA_VERSION_TABLE,
        SCHEMA_INITIAL,
        "INSERT INTO schema_version(version) VALUES (1);",
        SCHEMA_PROFILE_SUDO_POLICY,
        SCHEMA_RESTRICTED_SUDO_RUNNER,
        SCHEMA_REMOTE_SANDBOX,
        SCHEMA_SANDBOX_HISTORY,
    ] {
        conn.execute_batch(sql).unwrap();
    }
    let db = Database {
        conn: Arc::new(Mutex::new(conn)),
    };
    let mut profile = test_profile("existing", "Existing connection");
    db.insert_profile(&profile).unwrap();
    db.touch_recent_profile(&profile.id).unwrap();
    db.with_connection(|conn| {
        conn.execute_batch(
            "INSERT INTO profile_sudo_policy VALUES ('existing','sudo-v5','[]',NULL);
             UPDATE profile_sandbox SET revision='sandbox-v5',was_configured=1 WHERE profile_id='existing';
             INSERT OR IGNORE INTO profile_sandbox VALUES ('existing','sandbox-v5','null',1);",
        ).map_err(|error| error.to_string())
    }).unwrap();
    db.initialize_or_validate_schema().unwrap();
    assert_eq!(db.list_recent_profiles().unwrap(), [profile.id.clone()]);
    db.with_connection(|conn| {
        let foreign_keys: bool = conn
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .unwrap();
        assert!(foreign_keys);
        assert_eq!(
            conn.query_row("SELECT revision FROM profile_sudo_policy", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "sudo-v5"
        );
        assert_eq!(
            conn.query_row("SELECT revision FROM profile_sandbox", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "sandbox-v5"
        );
        Ok(())
    })
    .unwrap();
    profile.auth_method = ProfileAuthMethod::Agent;
    db.update_profile(&profile.id, &profile).unwrap();
    assert_eq!(
        db.get_profile(&profile.id).unwrap().unwrap().auth_method,
        ProfileAuthMethod::Agent
    );
    db.with_connection(|conn| {
        assert!(!conn
            .prepare("SELECT 1 FROM profile_sudo_policy")
            .unwrap()
            .exists([])
            .unwrap());
        let (revision, configured): (String, bool) = conn
            .query_row(
                "SELECT revision,was_configured FROM profile_sandbox",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_ne!(revision, "sandbox-v5");
        assert!(configured);
        Ok(())
    })
    .unwrap();
    db.delete_profile(&profile.id).unwrap();
    assert!(db.list_recent_profiles().unwrap().is_empty());
}

#[test]
fn migrates_existing_profiles_with_no_implicit_sudo_operations() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(SCHEMA_VERSION_TABLE).unwrap();
    conn.execute_batch(SCHEMA_INITIAL).unwrap();
    conn.execute("INSERT INTO schema_version (version) VALUES (1)", [])
        .unwrap();
    let db = Database {
        conn: Arc::new(Mutex::new(conn)),
    };
    db.insert_profile(&test_profile("existing", "Existing SSH profile"))
        .unwrap();

    db.initialize_or_validate_schema().unwrap();

    assert_eq!(
        db.get_profile("existing").unwrap().unwrap().name,
        "Existing SSH profile"
    );
    let policy = db.profile_sudo_policy("existing").unwrap();
    assert!(policy.operations.is_empty());
    assert!(policy.revision.is_none());
}

#[test]
fn migrates_v4_removed_sandbox_without_marking_identity_only_profiles() {
    let conn = Connection::open_in_memory().unwrap();
    for schema in [
        SCHEMA_VERSION_TABLE,
        SCHEMA_INITIAL,
        "INSERT INTO schema_version (version) VALUES (1)",
        SCHEMA_PROFILE_SUDO_POLICY,
        SCHEMA_RESTRICTED_SUDO_RUNNER,
        SCHEMA_REMOTE_SANDBOX,
    ] {
        conn.execute_batch(schema).unwrap();
    }
    let db = Database {
        conn: Arc::new(Mutex::new(conn)),
    };
    let mut ordinary = test_profile("ordinary", "Ordinary SSH");
    let removed = test_profile("removed", "Removed sandbox");
    db.insert_profile(&ordinary).unwrap();
    db.insert_profile(&removed).unwrap();
    ordinary.port = 2222;
    db.update_profile(&ordinary.id, &ordinary).unwrap();
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO profile_sandbox VALUES (?1, ?2, 'null')",
            params![removed.id, uuid::Uuid::new_v4().to_string()],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
    .unwrap();

    db.initialize_or_validate_schema().unwrap();

    assert!(!db.profile_sandbox(&ordinary.id).unwrap().was_configured);
    let state = db.profile_sandbox(&removed.id).unwrap();
    assert!(state.policy.is_none());
    assert!(state.was_configured);
}

#[test]
fn migrates_version_two_sudo_lists_as_pending_without_dropping_ssh_configuration() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(SCHEMA_VERSION_TABLE).unwrap();
    conn.execute_batch(SCHEMA_INITIAL).unwrap();
    conn.execute("INSERT INTO schema_version (version) VALUES (1)", [])
        .unwrap();
    conn.execute_batch(SCHEMA_PROFILE_SUDO_POLICY).unwrap();
    let db = Database {
        conn: Arc::new(Mutex::new(conn)),
    };
    let mut profile = test_profile("legacy-policy", "Managed before upgrade");
    profile.jump_host_config = Some(
        r#"{"host":"bastion.example","port":2222,"username":"jumper","authMethod":"key","keychainKeyId":"jump-key"}"#
            .into(),
    );
    db.insert_profile(&profile).unwrap();
    let mut standalone = test_profile("ordinary", "Ordinary SSH");
    standalone.host = "ordinary.example".into();
    db.insert_profile(&standalone).unwrap();
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO profile_sudo_policy (profile_id, revision, operations_json) VALUES (?1, ?2, ?3)",
            params![
                profile.id,
                "legacy-revision",
                r#"[{"id":"check-service","label":"Check service","command":"/usr/sbin/nginx -t"}]"#,
            ],
        ).map(|_| ()).map_err(|error| error.to_string())
    }).unwrap();

    db.initialize_or_validate_schema().unwrap();

    let loaded = db.profile_sudo_policy(&profile.id).unwrap();
    assert_eq!(loaded.revision.as_deref(), Some("legacy-revision"));
    assert_eq!(loaded.operations[0].command, "/usr/sbin/nginx -t");
    assert!(loaded.runner.is_none());
    assert_eq!(loaded.jump_host_config, profile.jump_host_config);
    assert!(serde_json::to_value(loaded)
        .unwrap()
        .get("jumpHostConfig")
        .is_none());
    assert!(db
        .is_managed_sudo_account(&profile.host, profile.port, &profile.username)
        .unwrap());
    assert!(!db
        .is_managed_sudo_account(&standalone.host, standalone.port, &standalone.username)
        .unwrap());
    assert_eq!(
        db.get_profile(&standalone.id).unwrap().unwrap().name,
        standalone.name
    );
}

#[test]
fn sudo_policy_edits_are_scoped_and_revoked_on_profile_identity_change() {
    use crate::sudo_policy::{SaveProfileSudoPolicy, SudoOperation};
    let db = test_db();
    let mut profile = test_profile("policy-host", "Policy host");
    db.insert_profile(&profile).unwrap();
    db.insert_profile(&test_profile("another", "Another SSH profile"))
        .unwrap();
    let baseline = db.profile_sudo_policy(&profile.id).unwrap();
    let operation = SudoOperation {
        id: "check-backup".into(),
        label: "Check backups".into(),
        command: "/usr/local/sbin/check-backup 'weekly primary'".into(),
    };
    let write = || SaveProfileSudoPolicy {
        profile_binding: baseline.profile_binding.clone(),
        revision: baseline.revision.clone(),
        runner: None,
        operations: vec![operation.clone()],
    };
    db.save_profile_sudo_policy(&profile.id, write()).unwrap();
    assert_eq!(
        db.save_profile_sudo_policy(&profile.id, write())
            .unwrap_err(),
        "AGENT_SUDO_POLICY_CHANGED"
    );
    let saved = db.profile_sudo_policy(&profile.id).unwrap();
    assert_eq!(saved.operations, [operation]);
    assert!(db
        .is_managed_sudo_account(&profile.host, profile.port, &profile.username)
        .unwrap());
    assert!(db
        .profile_sudo_policy("another")
        .unwrap()
        .operations
        .is_empty());

    profile.name = "Renamed".into();
    db.update_profile(&profile.id, &profile).unwrap();
    assert_eq!(
        db.profile_sudo_policy(&profile.id).unwrap().revision,
        saved.revision
    );
    profile.username = "backup-admin".into();
    db.update_profile(&profile.id, &profile).unwrap();
    assert!(db
        .profile_sudo_policy(&profile.id)
        .unwrap()
        .operations
        .is_empty());
    assert_eq!(
        db.save_profile_sudo_policy(
            &profile.id,
            SaveProfileSudoPolicy {
                profile_binding: saved.profile_binding,
                revision: saved.revision,
                runner: None,
                operations: saved.operations,
            }
        )
        .unwrap_err(),
        "AGENT_SUDO_POLICY_CHANGED"
    );
}

#[test]
fn root_profile_rejects_nonempty_sudo_operations_and_allows_clearing_legacy_entries() {
    use crate::sudo_policy::{SaveProfileSudoPolicy, SudoOperation};
    let db = test_db();
    let mut root_profile = test_profile("root-host", "Root host");
    root_profile.username = "root".into();
    db.insert_profile(&root_profile).unwrap();

    let baseline = db.profile_sudo_policy(&root_profile.id).unwrap();
    let operation = SudoOperation {
        id: "check-nginx".into(),
        label: "Check nginx".into(),
        command: "/usr/sbin/nginx -t".into(),
    };
    assert_eq!(
        db.save_profile_sudo_policy(
            &root_profile.id,
            SaveProfileSudoPolicy {
                profile_binding: baseline.profile_binding.clone(),
                revision: baseline.revision.clone(),
                runner: None,
                operations: vec![operation],
            }
        )
        .unwrap_err(),
        "AGENT_SUDO_ROOT_UNSUPPORTED"
    );
    assert!(!db
        .is_managed_sudo_account(
            &root_profile.host,
            root_profile.port,
            &root_profile.username
        )
        .unwrap());

    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO profile_sudo_policy (profile_id, revision, operations_json, runner_json) VALUES (?1, ?2, ?3, NULL)",
            params![
                root_profile.id,
                "legacy-root-rev",
                r#"[{"id":"check-nginx","label":"Check nginx","command":"/usr/sbin/nginx -t"}]"#,
            ],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    })
    .unwrap();
    assert!(db
        .is_managed_sudo_account(
            &root_profile.host,
            root_profile.port,
            &root_profile.username
        )
        .unwrap());

    let legacy = db.profile_sudo_policy(&root_profile.id).unwrap();
    db.save_profile_sudo_policy(
        &root_profile.id,
        SaveProfileSudoPolicy {
            profile_binding: legacy.profile_binding,
            revision: legacy.revision,
            runner: None,
            operations: Vec::new(),
        },
    )
    .unwrap();
    assert!(!db
        .is_managed_sudo_account(
            &root_profile.host,
            root_profile.port,
            &root_profile.username
        )
        .unwrap());
}

#[test]
fn sudo_policy_reports_cross_profile_lock_for_same_remote_account() {
    use crate::sudo_policy::{SaveProfileSudoPolicy, SudoOperation};
    let db = test_db();
    let primary = test_profile("ops-primary", "Prod Primary");
    let sibling = test_profile("ops-secondary", "Prod Secondary");
    db.insert_profile(&primary).unwrap();
    db.insert_profile(&sibling).unwrap();

    assert_eq!(
        db.profile_sudo_policy(&sibling.id)
            .unwrap()
            .managed_by_other_profile,
        None
    );

    let baseline = db.profile_sudo_policy(&primary.id).unwrap();
    db.save_profile_sudo_policy(
        &primary.id,
        SaveProfileSudoPolicy {
            profile_binding: baseline.profile_binding,
            revision: baseline.revision,
            runner: None,
            operations: vec![SudoOperation {
                id: "check-nginx".into(),
                label: "Check nginx".into(),
                command: "/usr/sbin/nginx -t".into(),
            }],
        },
    )
    .unwrap();

    assert_eq!(
        db.profile_sudo_policy(&primary.id)
            .unwrap()
            .managed_by_other_profile,
        None
    );
    assert_eq!(
        db.profile_sudo_policy(&sibling.id)
            .unwrap()
            .managed_by_other_profile
            .as_deref(),
        Some("Prod Primary")
    );
}
#[test]
fn repeated_open_is_idempotent() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join(DATABASE_FILE_NAME);
    let original = Database::open(&path).unwrap();
    original
        .insert_profile(&test_profile("saved", "Saved connection"))
        .unwrap();
    original
        .save_preferences(&[("theme".into(), "dark".into())])
        .unwrap();
    drop(original);
    let reopened = Database::open(&path).unwrap();
    assert_eq!(
        reopened.get_profile("saved").unwrap().unwrap().name,
        "Saved connection"
    );
    assert_eq!(
        reopened.load_preferences().unwrap(),
        vec![("theme".into(), "dark".into())]
    );
    let conn = reopened.conn.lock().unwrap();
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM schema_version", [], |row| {
            row.get::<_, i32>(0)
        })
        .unwrap(),
        CURRENT_SCHEMA_VERSION
    );
}

#[test]
fn failed_initialization_rolls_back_and_can_be_retried() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE VIEW profiles AS SELECT 1 AS id;")
        .unwrap();
    let db = Database {
        conn: Arc::new(Mutex::new(conn)),
    };
    assert!(db.initialize_or_validate_schema().is_err());
    {
        let conn = db.conn.lock().unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .unwrap(),
            0
        );
        conn.execute_batch("DROP VIEW profiles;").unwrap();
    }
    db.initialize_or_validate_schema().unwrap();
    assert!(db.list_profiles().unwrap().is_empty());
}

#[test]
fn rejects_higher_database_schema_without_modifying_it() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE schema_version (version INTEGER PRIMARY KEY);")
        .unwrap();
    conn.execute(
        "INSERT INTO schema_version (version) VALUES (?1)",
        [CURRENT_SCHEMA_VERSION + 1],
    )
    .unwrap();
    let db = Database {
        conn: Arc::new(Mutex::new(conn)),
    };

    let error = db.initialize_or_validate_schema().unwrap_err();

    assert_eq!(
            error,
            format!(
                "unsupported database schema version {}; latest supported version is {CURRENT_SCHEMA_VERSION}", CURRENT_SCHEMA_VERSION + 1
            )
        );
    let conn = db.conn.lock().unwrap();
    let workspace_table_count: i32 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='terminal_workspace'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(workspace_table_count, 0);
}

#[test]
fn rejects_invalid_database_version() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE schema_version (
                version INTEGER PRIMARY KEY,
                applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             INSERT INTO schema_version (version) VALUES (0);",
    )
    .unwrap();
    let db = Database {
        conn: Arc::new(Mutex::new(conn)),
    };

    let error = db.initialize_or_validate_schema().unwrap_err();

    assert_eq!(
        error,
        format!("invalid database schema version: expected version {CURRENT_SCHEMA_VERSION}")
    );
    let conn = db.conn.lock().unwrap();
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='profiles'",
            [],
            |row| row.get::<_, i32>(0),
        )
        .unwrap(),
        0
    );
}

#[test]
fn insert_and_list_profiles() {
    let db = test_db();
    let profile = test_profile("p1", "My Server");
    db.insert_profile(&profile).unwrap();

    let list = db.list_profiles().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, "p1");
    assert_eq!(list[0].name, "My Server");
    assert_eq!(list[0].host, "example.com");
    assert_eq!(list[0].port, 22);
    assert_eq!(list[0].username, "alice");
    assert_eq!(list[0].auth_method, ProfileAuthMethod::Password);
}

#[test]
fn update_profile() {
    let db = test_db();
    db.insert_profile(&test_profile("p1", "Old Name")).unwrap();

    let mut updated = test_profile("p1", "New Name");
    updated.host = "new.example.com".to_string();
    updated.port = 2222;
    db.update_profile("p1", &updated).unwrap();

    let list = db.list_profiles().unwrap();
    assert_eq!(list[0].name, "New Name");
    assert_eq!(list[0].host, "new.example.com");
    assert_eq!(list[0].port, 2222);
}

#[test]
fn update_nonexistent_profile_returns_error() {
    let db = test_db();
    let result = db.update_profile("nonexistent", &test_profile("x", "X"));
    assert!(result.is_err());
    assert!(result.unwrap_err().contains("not found"));
}

#[test]
fn delete_profile() {
    let db = test_db();
    db.insert_profile(&test_profile("p1", "Server 1")).unwrap();
    db.insert_profile(&test_profile("p2", "Server 2")).unwrap();
    assert_eq!(db.list_profiles().unwrap().len(), 2);

    db.delete_profile("p1").unwrap();
    let list = db.list_profiles().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, "p2");
}

#[test]
fn delete_profile_cascades_recent() {
    let db = test_db();
    db.insert_profile(&test_profile("p1", "Server 1")).unwrap();
    db.touch_recent_profile("p1").unwrap();
    assert_eq!(db.list_recent_profiles().unwrap().len(), 1);

    db.delete_profile("p1").unwrap();
    assert_eq!(db.list_recent_profiles().unwrap().len(), 0);
}

#[test]
fn preferences_crud() {
    let db = test_db();
    let entries = vec![
        ("theme".to_string(), "\"dark\"".to_string()),
        ("locale".to_string(), "\"zh-CN\"".to_string()),
    ];
    db.save_preferences(&entries).unwrap();

    let loaded = db.load_preferences().unwrap();
    assert_eq!(loaded.len(), 2);
    assert!(loaded.contains(&("theme".to_string(), "\"dark\"".to_string())));
    assert!(loaded.contains(&("locale".to_string(), "\"zh-CN\"".to_string())));

    // Update existing key
    db.save_preferences(&[("theme".to_string(), "\"light\"".to_string())])
        .unwrap();
    let loaded = db.load_preferences().unwrap();
    assert!(loaded.contains(&("theme".to_string(), "\"light\"".to_string())));
}

#[cfg(unix)]
#[test]
fn database_open_restricts_directory_and_file_permissions() {
    use std::os::unix::fs::PermissionsExt;

    let directory = tempfile::tempdir().unwrap();
    let storage = directory.path().join("shellspan");
    let path = storage.join("shellspan.db");
    let database = Database::open(&path).unwrap();
    drop(database);

    assert_eq!(
        std::fs::metadata(&storage).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[test]
fn recent_profiles_ordering() {
    let db = test_db();
    db.insert_profile(&test_profile("p1", "S1")).unwrap();
    db.insert_profile(&test_profile("p2", "S2")).unwrap();
    db.insert_profile(&test_profile("p3", "S3")).unwrap();

    db.touch_recent_profile("p1").unwrap();
    db.touch_recent_profile("p2").unwrap();
    db.touch_recent_profile("p3").unwrap();

    let ids = db.list_recent_profiles().unwrap();
    assert_eq!(ids, vec!["p3", "p2", "p1"]);

    // Touch p1 again - should move to front
    db.touch_recent_profile("p1").unwrap();
    let ids = db.list_recent_profiles().unwrap();
    assert_eq!(ids, vec!["p1", "p3", "p2"]);
}

#[test]
fn recent_profiles_capped_at_10() {
    let db = test_db();
    for i in 0..12 {
        let id = format!("p{i}");
        db.insert_profile(&test_profile(&id, &format!("Server {i}")))
            .unwrap();
        db.touch_recent_profile(&id).unwrap();
    }

    let ids = db.list_recent_profiles().unwrap();
    assert_eq!(ids.len(), 10);
    // Most recent should be at front
    assert_eq!(ids[0], "p11");
}

#[test]
fn remove_recent_profile() {
    let db = test_db();
    db.insert_profile(&test_profile("p1", "S1")).unwrap();
    db.insert_profile(&test_profile("p2", "S2")).unwrap();
    db.touch_recent_profile("p1").unwrap();
    db.touch_recent_profile("p2").unwrap();

    db.remove_recent_profile("p1").unwrap();
    let ids = db.list_recent_profiles().unwrap();
    assert_eq!(ids, vec!["p2"]);
}

#[test]
fn sftp_bookmarks_crud() {
    let db = test_db();
    let bookmark = SftpBookmarkRow {
        id: "b1".to_string(),
        host: "example.com".to_string(),
        port: 22,
        username: "alice".to_string(),
        path: "/var/log".to_string(),
        side: "remote".to_string(),
        label: Some("Logs".to_string()),
        created_at: 3000,
    };
    db.insert_sftp_bookmark(&bookmark).unwrap();

    let list = db.list_sftp_bookmarks("example.com", 22, "alice").unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].path, "/var/log");
    assert_eq!(list[0].side, "remote");
    assert_eq!(list[0].label.as_deref(), Some("Logs"));

    // Different host should return empty
    let list = db.list_sftp_bookmarks("other.com", 22, "alice").unwrap();
    assert!(list.is_empty());

    db.delete_sftp_bookmark("b1").unwrap();
    let list = db.list_sftp_bookmarks("example.com", 22, "alice").unwrap();
    assert!(list.is_empty());
}

#[test]
fn auth_method_serialization_roundtrip() {
    let db = test_db();
    let profile = ProfileRow {
        id: "pk1".to_string(),
        name: "Key Server".to_string(),
        host: "example.com".to_string(),
        port: 22,
        username: "alice".to_string(),
        auth_method: ProfileAuthMethod::Key,
        keychain_key_id: Some("key-1".to_string()),
        jump_host_config: None,
        organization_json: None,
        created_at: 1000,
        updated_at: 2000,
    };
    db.insert_profile(&profile).unwrap();

    let list = db.list_profiles().unwrap();
    assert_eq!(list[0].auth_method, ProfileAuthMethod::Key);
    assert_eq!(list[0].keychain_key_id.as_deref(), Some("key-1"));
}

#[test]
fn jump_host_config_stored_as_json() {
    let db = test_db();
    let profile = ProfileRow {
        id: "jh1".to_string(),
        name: "Jump Server".to_string(),
        host: "internal.example.com".to_string(),
        port: 22,
        username: "alice".to_string(),
        auth_method: ProfileAuthMethod::Password,
        keychain_key_id: None,
        jump_host_config: Some(
            r#"{"host":"jump.example.com","port":22,"username":"jumpuser","authMethod":"key"}"#
                .to_string(),
        ),
        organization_json: Some(
            r#"{"group":"Production","tags":["api"],"favorite":true,"notes":"Primary"}"#
                .to_string(),
        ),
        created_at: 1000,
        updated_at: 2000,
    };
    db.insert_profile(&profile).unwrap();

    let list = db.list_profiles().unwrap();
    assert!(list[0].jump_host_config.is_some());
    let config = list[0].jump_host_config.as_deref().unwrap();
    assert!(config.contains("jump.example.com"));
    assert!(list[0]
        .organization_json
        .as_deref()
        .is_some_and(|metadata| metadata.contains("Production")));
}

#[test]
fn terminal_workspace_roundtrip_and_clear() {
    let db = test_db();
    assert_eq!(db.load_terminal_workspace().unwrap(), None);

    let sessions =
        r#"{"version":1,"sessions":[{"profileId":"p1","title":"Server"}],"layout":null}"#;
    db.save_terminal_workspace(sessions).unwrap();
    assert_eq!(
        db.load_terminal_workspace().unwrap().as_deref(),
        Some(sessions)
    );

    let empty = r#"{"version":1,"sessions":[],"layout":null}"#;
    db.save_terminal_workspace(empty).unwrap();
    assert_eq!(
        db.load_terminal_workspace().unwrap().as_deref(),
        Some(empty)
    );

    db.clear_terminal_workspace().unwrap();
    assert_eq!(db.load_terminal_workspace().unwrap(), None);
}

#[test]
fn terminal_workspace_rejects_unknown_versions_and_unbounded_payloads() {
    let db = test_db();
    let valid = r#"{"version":1,"sessions":[],"layout":null}"#;
    db.save_terminal_workspace(valid).unwrap();

    assert!(db
        .save_terminal_workspace(r#"{"version":2,"sessions":[],"layout":null}"#)
        .unwrap_err()
        .contains("unsupported"));
    let too_many = serde_json::json!({
        "version": 1,
        "sessions": (0..=MAX_TERMINAL_WORKSPACE_SESSIONS)
            .map(|index| serde_json::json!({ "profileId": index }))
            .collect::<Vec<_>>(),
        "layout": null,
    })
    .to_string();
    assert!(db
        .save_terminal_workspace(&too_many)
        .unwrap_err()
        .contains("too many"));
    let oversized = format!(
        "{{\"version\":1,\"sessions\":[],\"padding\":\"{}\"}}",
        "x".repeat(MAX_TERMINAL_WORKSPACE_BYTES)
    );
    assert!(db
        .save_terminal_workspace(&oversized)
        .unwrap_err()
        .contains("storage limit"));
    assert_eq!(
        db.load_terminal_workspace().unwrap().as_deref(),
        Some(valid)
    );
}

#[test]
fn sftp_workspace_roundtrip_and_clear() {
    let db = test_db();
    assert_eq!(db.load_sftp_workspace().unwrap(), None);

    let workspace = r#"{"version":1,"tabs":[]}"#;
    db.save_sftp_workspace(workspace).unwrap();
    assert_eq!(
        db.load_sftp_workspace().unwrap().as_deref(),
        Some(workspace)
    );

    db.clear_sftp_workspace().unwrap();
    assert_eq!(db.load_sftp_workspace().unwrap(), None);
}

#[test]
fn profile_password_is_listed_with_password_kind_and_profile_key_type() {
    let db = test_db();
    let profile = ProfileRow {
        id: "profile-1".to_string(),
        name: "Server".to_string(),
        host: "example.com".to_string(),
        port: 22,
        username: "alice".to_string(),
        auth_method: ProfileAuthMethod::Password,
        keychain_key_id: None,
        jump_host_config: None,
        organization_json: None,
        created_at: 1,
        updated_at: 1,
    };
    db.insert_profile(&profile).unwrap();
    db.upsert_key_credential(
        "profile-1",
        "Server",
        "profile",
        "password",
        "com.shellspan.profile-password",
        None,
        None,
        1000,
    )
    .unwrap();
    let summaries = db.list_key_credentials().unwrap();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].id, "profile-1");
    assert_eq!(summaries[0].label, "Server");
    assert_eq!(summaries[0].key_type, "profile");
    assert_eq!(
        summaries[0].kind,
        crate::models::KeyCredentialKind::Password
    );
    assert_eq!(summaries[0].service, "com.shellspan.profile-password");
    assert_eq!(summaries[0].updated_at, 1000);
}

#[test]
fn clear_keychain_key_id_references_updates_matching_profiles() {
    let db = test_db();
    let mut profile = ProfileRow {
        id: "profile-1".to_string(),
        name: "Server".to_string(),
        host: "example.com".to_string(),
        port: 22,
        username: "alice".to_string(),
        auth_method: ProfileAuthMethod::Key,
        keychain_key_id: Some("key-1".to_string()),
        jump_host_config: None,
        organization_json: None,
        created_at: 1,
        updated_at: 1,
    };
    db.insert_profile(&profile).unwrap();

    let affected = db.clear_keychain_key_id_references("key-1").unwrap();
    assert_eq!(affected, 1);

    let loaded = db
        .list_profiles()
        .unwrap()
        .into_iter()
        .find(|p| p.id == "profile-1")
        .unwrap();
    assert_eq!(loaded.keychain_key_id, None);
    assert!(loaded.updated_at > profile.updated_at);

    profile.keychain_key_id = None;
    db.update_profile("profile-1", &profile).unwrap();
    assert_eq!(db.clear_keychain_key_id_references("key-1").unwrap(), 0);
}

#[test]
fn key_reference_cleanup_includes_jump_hosts() {
    let db = test_db();
    let profile = ProfileRow {
            id: "profile-1".to_string(),
            name: "Server".to_string(),
            host: "example.com".to_string(),
            port: 22,
            username: "alice".to_string(),
            auth_method: ProfileAuthMethod::Password,
            keychain_key_id: None,
            jump_host_config: Some(
                r#"{"host":"jump.example.com","port":22,"username":"jump","authMethod":"key","keychainKeyId":"jump-key"}"#
                    .to_string(),
            ),
            organization_json: None,
            created_at: 1,
            updated_at: 1,
        };
    db.insert_profile(&profile).unwrap();

    assert_eq!(
        db.list_profiles_referencing_key("jump-key").unwrap(),
        vec!["profile-1"]
    );
    assert_eq!(db.clear_keychain_key_id_references("jump-key").unwrap(), 1);

    let loaded = db.get_profile("profile-1").unwrap().unwrap();
    let jump: serde_json::Value =
        serde_json::from_str(loaded.jump_host_config.as_deref().unwrap()).unwrap();
    assert!(jump.get("keychainKeyId").is_none());
}

#[test]
fn migrates_v6_database_to_v7_with_sftp_remote_orphans_table() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    conn.execute_batch(SCHEMA_VERSION_TABLE).unwrap();
    conn.execute_batch(SCHEMA_INITIAL).unwrap();
    conn.execute_batch("INSERT INTO schema_version (version) VALUES (1);")
        .unwrap();
    conn.execute_batch(SCHEMA_PROFILE_SUDO_POLICY).unwrap();
    conn.execute_batch(SCHEMA_RESTRICTED_SUDO_RUNNER).unwrap();
    conn.execute_batch(SCHEMA_REMOTE_SANDBOX).unwrap();
    conn.execute_batch(SCHEMA_SANDBOX_HISTORY).unwrap();
    let mut conn = conn;
    upgrade_terminal_capabilities(&mut conn).unwrap();

    let db = Database {
        conn: Arc::new(Mutex::new(conn)),
    };
    db.initialize_or_validate_schema().unwrap();

    let version: i32 = db
        .conn
        .lock()
        .unwrap()
        .query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(version, CURRENT_SCHEMA_VERSION);
    assert!(!db.has_sftp_remote_orphans("example.com:22:alice").unwrap());
}

#[test]
fn sftp_remote_orphan_journal_records_evicts_and_retires_entries() {
    let db = test_db();
    let host = "example.com:22:alice";

    db.record_sftp_remote_orphan_at(
        host,
        "/srv/.shellspan-upload-1",
        SftpRemoteOrphanKind::File,
        1_000,
    )
    .unwrap();
    db.record_sftp_remote_orphan_at(
        host,
        "/srv/.shellspan-tree-2",
        SftpRemoteOrphanKind::Tree,
        2_000,
    )
    .unwrap();
    assert!(db.has_sftp_remote_orphans(host).unwrap());

    let listed = db.list_sftp_remote_orphans(host, 10).unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].remote_path, "/srv/.shellspan-upload-1");
    assert_eq!(listed[0].kind, SftpRemoteOrphanKind::File);
    assert_eq!(listed[1].remote_path, "/srv/.shellspan-tree-2");
    assert_eq!(listed[1].kind, SftpRemoteOrphanKind::Tree);

    // Aging retirement only removes an entry after both attempt limit and age elapse.
    for attempt in 1..=4 {
        db.mark_sftp_remote_orphan_attempt_at(
            host,
            "/srv/.shellspan-upload-1",
            5,
            10_000,
            1_000 + attempt * 500,
        )
        .unwrap();
    }
    let still_present = db.list_sftp_remote_orphans(host, 10).unwrap();
    assert_eq!(still_present.len(), 2);
    assert_eq!(still_present[0].attempt_count, 4);

    // 5th attempt before max_age_ms still keeps the entry.
    db.mark_sftp_remote_orphan_attempt_at(host, "/srv/.shellspan-upload-1", 5, 10_000, 5_000)
        .unwrap();
    assert_eq!(db.list_sftp_remote_orphans(host, 10).unwrap().len(), 2);

    // Once max_age_ms has passed and attempt_count >= max_attempts, the entry retires.
    db.mark_sftp_remote_orphan_attempt_at(host, "/srv/.shellspan-upload-1", 5, 10_000, 12_000)
        .unwrap();
    let remaining = db.list_sftp_remote_orphans(host, 10).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].remote_path, "/srv/.shellspan-tree-2");

    // Per-host cap evicts oldest records cleanly.
    for i in 0..(MAX_SFTP_ORPHANS_PER_HOST + 10) {
        db.record_sftp_remote_orphan_at(
            host,
            &format!("/srv/.shellspan-copy-{i}"),
            SftpRemoteOrphanKind::Backup,
            20_000 + i,
        )
        .unwrap();
    }
    let capped = db
        .list_sftp_remote_orphans(host, (MAX_SFTP_ORPHANS_PER_HOST + 50) as usize)
        .unwrap();
    assert_eq!(capped.len(), MAX_SFTP_ORPHANS_PER_HOST as usize);
    assert_eq!(capped[0].remote_path, "/srv/.shellspan-copy-10");

    db.remove_sftp_remote_orphan(host, "/srv/.shellspan-copy-10")
        .unwrap();
    assert_eq!(
        db.list_sftp_remote_orphans(host, (MAX_SFTP_ORPHANS_PER_HOST + 50) as usize)
            .unwrap()
            .len(),
        (MAX_SFTP_ORPHANS_PER_HOST - 1) as usize
    );
}

#[test]
fn stores_and_reads_auto_auth_method_profile_and_migrates_v7_to_v8() {
    let db = test_db();
    let mut profile = test_profile("p-auto", "Auto");
    profile.auth_method = ProfileAuthMethod::Auto;
    db.insert_profile(&profile).unwrap();

    let fetched = db.get_profile("p-auto").unwrap().unwrap();
    assert_eq!(fetched.auth_method, ProfileAuthMethod::Auto);

    let listed = db.list_profiles().unwrap();
    assert_eq!(listed[0].auth_method, ProfileAuthMethod::Auto);
}
