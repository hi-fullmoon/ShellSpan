use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::{Arc, Mutex};

const CURRENT_SCHEMA_VERSION: i32 = 12;
const MAX_SFTP_ORPHANS_PER_HOST: i64 = 200;
const MAX_SFTP_ORPHANS_GLOBAL: i64 = 1000;
pub(crate) const DATABASE_FILE_NAME: &str = "main.db";
const TERMINAL_WORKSPACE_VERSION: u64 = 1;
const MAX_TERMINAL_WORKSPACE_BYTES: usize = 1024 * 1024;
const MAX_TERMINAL_WORKSPACE_SESSIONS: usize = 100;
const AGENT_SANDBOX_ENABLED_KEY: &str = "ai.agentSandboxEnabled";
#[cfg(target_os = "macos")]
const AGENT_SANDBOX_NETWORK_MODE_KEY: &str = "ai.agentSandboxNetworkMode";
#[cfg(target_os = "macos")]
const AGENT_SANDBOX_NETWORK_ALLOWLIST_KEY: &str = "ai.agentSandboxNetworkAllowlist";
const VIM_BRIDGE_AUTO_ATTACH_KEY: &str = "ai.vimBridgeAutoAttach";
const AGENT_MEMORY_AUTO_HOST_FACTS_KEY: &str = "ai.memoryAutoHostFacts";
const AGENT_MEMORY_PROPOSALS_ENABLED_KEY: &str = "ai.memoryProposalsEnabled";
const AGENT_SANDBOX_DISABLED: &str = "AGENT_SANDBOX_DISABLED: enable Agent sandbox in AI Settings";

fn validate_terminal_workspace(workspace_json: &str) -> Result<(), String> {
    if workspace_json.len() > MAX_TERMINAL_WORKSPACE_BYTES {
        return Err("terminal workspace exceeds the storage limit".to_string());
    }
    let workspace: serde_json::Value = serde_json::from_str(workspace_json)
        .map_err(|_| "terminal workspace must be valid JSON".to_string())?;
    let object = workspace
        .as_object()
        .ok_or_else(|| "terminal workspace must be an object".to_string())?;
    if object.get("version").and_then(serde_json::Value::as_u64) != Some(TERMINAL_WORKSPACE_VERSION)
    {
        return Err("terminal workspace version is unsupported".to_string());
    }
    let sessions = object
        .get("sessions")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "terminal workspace sessions must be an array".to_string())?;
    if sessions.len() > MAX_TERMINAL_WORKSPACE_SESSIONS {
        return Err("terminal workspace has too many sessions".to_string());
    }
    Ok(())
}

const SCHEMA_VERSION_TABLE: &str = "
CREATE TABLE schema_version (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);
";

const SCHEMA_INITIAL: &str = "
CREATE TABLE profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    username TEXT NOT NULL,
    auth_method TEXT NOT NULL CHECK(auth_method IN ('password', 'key')),
    keychain_key_id TEXT,
    jump_host_config TEXT,
    organization_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE preferences (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE recent_profiles (
    profile_id TEXT NOT NULL,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY (profile_id),
    FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
);

CREATE TABLE sftp_bookmarks (
    id TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    username TEXT NOT NULL,
    path TEXT NOT NULL,
    side TEXT NOT NULL CHECK(side IN ('local', 'remote')),
    label TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE terminal_workspace (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    sessions_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE sftp_workspace (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    workspace_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE key_credentials (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    key_type TEXT DEFAULT 'unknown',
    kind TEXT NOT NULL DEFAULT 'keyFile',
    public_key TEXT,
    certificate TEXT,
    service TEXT NOT NULL DEFAULT 'com.shellspan.key'
);
";

const SCHEMA_PROFILE_SUDO_POLICY: &str = "
CREATE TABLE profile_sudo_policy (
    profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
    revision TEXT NOT NULL,
    operations_json TEXT NOT NULL
);

CREATE TRIGGER revoke_sudo_policy_on_profile_identity_change
AFTER UPDATE OF host, port, username, auth_method, keychain_key_id, jump_host_config ON profiles
WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port
  OR OLD.username IS NOT NEW.username OR OLD.auth_method IS NOT NEW.auth_method
  OR OLD.keychain_key_id IS NOT NEW.keychain_key_id OR OLD.jump_host_config IS NOT NEW.jump_host_config
BEGIN
    DELETE FROM profile_sudo_policy WHERE profile_id = NEW.id;
END;

INSERT INTO schema_version (version) VALUES (2);
";

const SCHEMA_RESTRICTED_SUDO_RUNNER: &str = "
ALTER TABLE profile_sudo_policy ADD COLUMN runner_json TEXT;
INSERT INTO schema_version (version) VALUES (3);
";

const SCHEMA_REMOTE_SANDBOX: &str = "
CREATE TABLE profile_sandbox (
    profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
    revision TEXT NOT NULL,
    policy_json TEXT NOT NULL
);

CREATE TRIGGER revise_sandbox_on_identity_change
AFTER UPDATE OF host, port, username, auth_method, keychain_key_id, jump_host_config ON profiles
WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port OR OLD.username IS NOT NEW.username
  OR OLD.auth_method IS NOT NEW.auth_method OR OLD.keychain_key_id IS NOT NEW.keychain_key_id
  OR OLD.jump_host_config IS NOT NEW.jump_host_config
BEGIN
    INSERT INTO profile_sandbox VALUES (NEW.id, lower(hex(randomblob(16))), 'null')
    ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision;
END;

INSERT INTO schema_version (version) VALUES (4);
";

const SCHEMA_SANDBOX_HISTORY: &str = "
ALTER TABLE profile_sandbox ADD COLUMN was_configured INTEGER NOT NULL DEFAULT 0;
-- v4 policy saves used UUID strings and identity-only revisions used 32 hex digits.
UPDATE profile_sandbox SET was_configured = 1 WHERE policy_json <> 'null' OR length(revision) = 36;

DROP TRIGGER IF EXISTS revise_sandbox_on_identity_change;
CREATE TRIGGER revise_sandbox_on_identity_change
AFTER UPDATE OF host, port, username, auth_method, keychain_key_id, jump_host_config ON profiles
WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port OR OLD.username IS NOT NEW.username
  OR OLD.auth_method IS NOT NEW.auth_method OR OLD.keychain_key_id IS NOT NEW.keychain_key_id
  OR OLD.jump_host_config IS NOT NEW.jump_host_config
BEGIN
    INSERT INTO profile_sandbox (profile_id, revision, policy_json)
    VALUES (NEW.id, lower(hex(randomblob(16))), 'null')
    ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision;
END;

INSERT INTO schema_version (version) VALUES (5);
";

const SCHEMA_TERMINAL_CAPABILITIES: &str = "
CREATE TABLE profiles_v6 (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    username TEXT NOT NULL,
    auth_method TEXT NOT NULL CHECK(auth_method IN ('password', 'key', 'agent', 'keyboardInteractive')),
    keychain_key_id TEXT,
    jump_host_config TEXT,
    organization_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
INSERT INTO profiles_v6
    SELECT id, name, host, port, username, auth_method, keychain_key_id,
           jump_host_config, organization_json, created_at, updated_at FROM profiles;
DROP TABLE profiles;
ALTER TABLE profiles_v6 RENAME TO profiles;

CREATE TRIGGER revoke_sudo_policy_on_profile_identity_change
AFTER UPDATE OF host, port, username, auth_method, keychain_key_id, jump_host_config ON profiles
WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port
  OR OLD.username IS NOT NEW.username OR OLD.auth_method IS NOT NEW.auth_method
  OR OLD.keychain_key_id IS NOT NEW.keychain_key_id OR OLD.jump_host_config IS NOT NEW.jump_host_config
BEGIN
    DELETE FROM profile_sudo_policy WHERE profile_id = NEW.id;
END;

CREATE TRIGGER revise_sandbox_on_identity_change
AFTER UPDATE OF host, port, username, auth_method, keychain_key_id, jump_host_config ON profiles
WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port OR OLD.username IS NOT NEW.username
  OR OLD.auth_method IS NOT NEW.auth_method OR OLD.keychain_key_id IS NOT NEW.keychain_key_id
  OR OLD.jump_host_config IS NOT NEW.jump_host_config
BEGIN
    INSERT INTO profile_sandbox (profile_id, revision, policy_json)
    VALUES (NEW.id, lower(hex(randomblob(16))), 'null')
    ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision;
END;

INSERT INTO schema_version (version) VALUES (6);
";

const SCHEMA_SFTP_REMOTE_ORPHANS: &str = "
CREATE TABLE sftp_remote_orphans (
    id INTEGER PRIMARY KEY,
    host_key TEXT NOT NULL,
    remote_path TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('file', 'tree', 'backup')),
    created_at INTEGER NOT NULL,
    last_attempt_at INTEGER,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    UNIQUE(host_key, remote_path)
);

CREATE INDEX idx_sftp_remote_orphans_host
    ON sftp_remote_orphans (host_key, created_at);

INSERT INTO schema_version (version) VALUES (7);
";

const SCHEMA_AUTO_AUTH_METHOD: &str = "
CREATE TABLE profiles_v8 (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    username TEXT NOT NULL,
    auth_method TEXT NOT NULL CHECK(auth_method IN ('auto', 'password', 'key', 'agent', 'keyboardInteractive')),
    keychain_key_id TEXT,
    jump_host_config TEXT,
    organization_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
INSERT INTO profiles_v8
    SELECT id, name, host, port, username, auth_method, keychain_key_id,
           jump_host_config, organization_json, created_at, updated_at FROM profiles;
DROP TABLE profiles;
ALTER TABLE profiles_v8 RENAME TO profiles;

CREATE TRIGGER revoke_sudo_policy_on_profile_identity_change
AFTER UPDATE OF host, port, username, auth_method, keychain_key_id, jump_host_config ON profiles
WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port
  OR OLD.username IS NOT NEW.username OR OLD.auth_method IS NOT NEW.auth_method
  OR OLD.keychain_key_id IS NOT NEW.keychain_key_id OR OLD.jump_host_config IS NOT NEW.jump_host_config
BEGIN
    DELETE FROM profile_sudo_policy WHERE profile_id = NEW.id;
END;

CREATE TRIGGER revise_sandbox_on_identity_change
AFTER UPDATE OF host, port, username, auth_method, keychain_key_id, jump_host_config ON profiles
WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port OR OLD.username IS NOT NEW.username
  OR OLD.auth_method IS NOT NEW.auth_method OR OLD.keychain_key_id IS NOT NEW.keychain_key_id
  OR OLD.jump_host_config IS NOT NEW.jump_host_config
BEGIN
    INSERT INTO profile_sandbox (profile_id, revision, policy_json)
    VALUES (NEW.id, lower(hex(randomblob(16))), 'null')
    ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision;
END;

INSERT INTO schema_version (version) VALUES (8);
";

const SCHEMA_AGENT_MEMORY: &str = "
CREATE TABLE agent_memory_entries (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK(scope IN ('user', 'profile')),
    profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('fact', 'rule', 'preference')),
    fact_key TEXT,
    content TEXT NOT NULL,
    reason TEXT,
    source TEXT NOT NULL CHECK(source IN ('auto', 'proposed', 'manual')),
    pinned INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'proposed', 'stale', 'disabled')),
    hit_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    verified_at INTEGER NOT NULL,
    CHECK (
        (scope = 'user' AND profile_id IS NULL)
        OR (scope = 'profile' AND profile_id IS NOT NULL)
    )
);

CREATE UNIQUE INDEX idx_agent_memory_profile_fact_key
    ON agent_memory_entries(profile_id, fact_key)
    WHERE scope = 'profile' AND fact_key IS NOT NULL AND status = 'active';

CREATE INDEX idx_agent_memory_scope_profile_status
    ON agent_memory_entries(scope, profile_id, status);

CREATE TRIGGER invalidate_agent_memory_on_profile_identity_change
AFTER UPDATE OF host, port, username, auth_method, keychain_key_id, jump_host_config ON profiles
WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port
  OR OLD.username IS NOT NEW.username OR OLD.auth_method IS NOT NEW.auth_method
  OR OLD.keychain_key_id IS NOT NEW.keychain_key_id OR OLD.jump_host_config IS NOT NEW.jump_host_config
BEGIN
    DELETE FROM agent_memory_entries
    WHERE profile_id = NEW.id AND (source = 'auto' OR status = 'proposed');

    UPDATE agent_memory_entries
    SET status = 'stale'
    WHERE profile_id = NEW.id AND source != 'auto' AND status = 'active';
END;

INSERT INTO schema_version (version) VALUES (9);
";

const SCHEMA_PROFILE_APPROVAL_RULES: &str = "
CREATE TABLE profile_approval_rules (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    rule_kind TEXT NOT NULL CHECK(rule_kind IN ('commandPrefix', 'tool')),
    rule_key TEXT NOT NULL,
    executable TEXT,
    subcommand TEXT,
    tool_name TEXT,
    status TEXT NOT NULL CHECK(status IN ('observed', 'allowed')),
    manual_approvals INTEGER NOT NULL DEFAULT 0,
    auto_hits INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_used_at INTEGER,
    UNIQUE(profile_id, rule_kind, rule_key)
);

CREATE INDEX idx_profile_approval_rules_profile_status
    ON profile_approval_rules(profile_id, status);

CREATE TRIGGER revoke_approval_rules_on_profile_identity_change
AFTER UPDATE OF host, port, username, auth_method, keychain_key_id, jump_host_config ON profiles
WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port
  OR OLD.username IS NOT NEW.username OR OLD.auth_method IS NOT NEW.auth_method
  OR OLD.keychain_key_id IS NOT NEW.keychain_key_id OR OLD.jump_host_config IS NOT NEW.jump_host_config
BEGIN
    DELETE FROM profile_approval_rules WHERE profile_id = NEW.id;
END;

INSERT INTO schema_version (version) VALUES (10);
";

const MAX_SESSION_DIGESTS_PER_PROFILE: i64 = 200;
const MAX_SESSION_DIGESTS_GLOBAL: i64 = 1000;

const SCHEMA_AGENT_SESSION_DIGESTS: &str = "
CREATE TABLE agent_session_digests (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
    target_kind TEXT NOT NULL CHECK(target_kind IN ('local', 'remote')),
    host_label TEXT,
    session_title TEXT,
    user_request TEXT NOT NULL,
    outcome_summary TEXT NOT NULL,
    commands_summary TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX idx_agent_session_digests_profile_updated
    ON agent_session_digests(profile_id, updated_at DESC);

CREATE INDEX idx_agent_session_digests_session
    ON agent_session_digests(session_id);

CREATE VIRTUAL TABLE agent_session_digests_fts USING fts5(
    session_title,
    user_request,
    outcome_summary,
    commands_summary,
    content='agent_session_digests',
    content_rowid='rowid',
    tokenize='unicode61'
);

CREATE TRIGGER agent_session_digests_ai AFTER INSERT ON agent_session_digests BEGIN
    INSERT INTO agent_session_digests_fts(rowid, session_title, user_request, outcome_summary, commands_summary)
    VALUES (NEW.rowid, COALESCE(NEW.session_title, ''), NEW.user_request, NEW.outcome_summary, NEW.commands_summary);
END;

CREATE TRIGGER agent_session_digests_ad AFTER DELETE ON agent_session_digests BEGIN
    INSERT INTO agent_session_digests_fts(agent_session_digests_fts, rowid, session_title, user_request, outcome_summary, commands_summary)
    VALUES ('delete', OLD.rowid, COALESCE(OLD.session_title, ''), OLD.user_request, OLD.outcome_summary, OLD.commands_summary);
END;

CREATE TRIGGER agent_session_digests_au AFTER UPDATE ON agent_session_digests BEGIN
    INSERT INTO agent_session_digests_fts(agent_session_digests_fts, rowid, session_title, user_request, outcome_summary, commands_summary)
    VALUES ('delete', OLD.rowid, COALESCE(OLD.session_title, ''), OLD.user_request, OLD.outcome_summary, OLD.commands_summary);
    INSERT INTO agent_session_digests_fts(rowid, session_title, user_request, outcome_summary, commands_summary)
    VALUES (NEW.rowid, COALESCE(NEW.session_title, ''), NEW.user_request, NEW.outcome_summary, NEW.commands_summary);
END;

CREATE TRIGGER clear_digests_on_profile_identity_change
AFTER UPDATE OF host, port, username, auth_method, keychain_key_id, jump_host_config ON profiles
WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port
  OR OLD.username IS NOT NEW.username OR OLD.auth_method IS NOT NEW.auth_method
  OR OLD.keychain_key_id IS NOT NEW.keychain_key_id OR OLD.jump_host_config IS NOT NEW.jump_host_config
BEGIN
    DELETE FROM agent_session_digests WHERE profile_id = NEW.id;
END;

INSERT INTO schema_version (version) VALUES (11);
";

const SCHEMA_LLM_USAGE: &str = "
CREATE TABLE llm_usage_daily (
    day_local TEXT NOT NULL,
    provider_preset TEXT NOT NULL,
    provider_kind TEXT NOT NULL,
    route_id TEXT NOT NULL,
    route_name TEXT NOT NULL,
    model_id TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK(source_kind IN ('main', 'subagent', 'compaction', 'title', 'other')),
    target_kind TEXT NOT NULL CHECK(target_kind IN ('local', 'remote')),
    request_count INTEGER NOT NULL DEFAULT 0,
    reported_usage_count INTEGER NOT NULL DEFAULT 0,
    uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (day_local, route_id, model_id, source_kind, target_kind)
);

CREATE INDEX idx_llm_usage_daily_day
    ON llm_usage_daily(day_local);

CREATE INDEX idx_llm_usage_daily_preset_day
    ON llm_usage_daily(provider_preset, day_local);

CREATE TABLE llm_usage_recorded_requests (
    request_id TEXT PRIMARY KEY,
    recorded_at INTEGER NOT NULL
);

CREATE INDEX idx_llm_usage_recorded_requests_time
    ON llm_usage_recorded_requests(recorded_at);

INSERT INTO schema_version (version) VALUES (12);
";

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentSessionDigestRow {
    pub(crate) id: String,
    pub(crate) session_id: String,
    pub(crate) turn_id: String,
    pub(crate) profile_id: Option<String>,
    pub(crate) target_kind: String,
    pub(crate) host_label: Option<String>,
    pub(crate) session_title: Option<String>,
    pub(crate) user_request: String,
    pub(crate) outcome_summary: String,
    pub(crate) commands_summary: String,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfileApprovalRuleRow {
    pub(crate) id: String,
    pub(crate) profile_id: String,
    pub(crate) rule_kind: String,
    pub(crate) rule_key: String,
    pub(crate) executable: Option<String>,
    pub(crate) subcommand: Option<String>,
    pub(crate) tool_name: Option<String>,
    pub(crate) status: String,
    pub(crate) manual_approvals: i64,
    pub(crate) auto_hits: i64,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
    pub(crate) last_used_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfileApprovalRuleSummary {
    pub(crate) profile_id: String,
    pub(crate) allowed_count: usize,
    pub(crate) total_auto_hits: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentMemoryRow {
    pub(crate) id: String,
    pub(crate) scope: String,
    pub(crate) profile_id: Option<String>,
    pub(crate) kind: String,
    pub(crate) fact_key: Option<String>,
    pub(crate) content: String,
    pub(crate) reason: Option<String>,
    pub(crate) source: String,
    pub(crate) pinned: bool,
    pub(crate) status: String,
    pub(crate) hit_count: i64,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
    pub(crate) verified_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum UpsertAutoFactOutcome {
    Inserted {
        entry: AgentMemoryRow,
        evicted_id: Option<String>,
    },
    Updated {
        entry: AgentMemoryRow,
        previous_content: String,
    },
    SkippedPinned {
        existing: AgentMemoryRow,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SftpRemoteOrphanKind {
    File,
    Tree,
    Backup,
}

impl SftpRemoteOrphanKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Tree => "tree",
            Self::Backup => "backup",
        }
    }

    fn from_str(value: &str) -> Result<Self, rusqlite::Error> {
        match value {
            "file" => Ok(Self::File),
            "tree" => Ok(Self::Tree),
            "backup" => Ok(Self::Backup),
            other => Err(rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                format!("unknown sftp remote orphan kind: {other}").into(),
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SftpRemoteOrphanRow {
    pub(crate) host_key: String,
    pub(crate) remote_path: String,
    pub(crate) kind: SftpRemoteOrphanKind,
    pub(crate) created_at: i64,
    pub(crate) last_attempt_at: Option<i64>,
    pub(crate) attempt_count: i64,
}

fn upgrade_terminal_capabilities(conn: &mut Connection) -> Result<(), String> {
    // SQLite requires disabling foreign-key actions before dropping a referenced
    // table. The write lock and integrity check keep the replacement atomic.
    conn.pragma_update(None, "foreign_keys", false)
        .map_err(|error| error.to_string())?;
    let migration = (|| -> Result<(), rusqlite::Error> {
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let version: i32 = tx.query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })?;
        if version == 5 {
            tx.execute_batch(SCHEMA_TERMINAL_CAPABILITIES)?;
        }
        let has_violation = tx.prepare("PRAGMA foreign_key_check")?.exists([])?;
        if has_violation {
            return Err(rusqlite::Error::InvalidQuery);
        }
        tx.commit()
    })();
    let restored = conn.pragma_update(None, "foreign_keys", true);
    migration
        .and(restored)
        .map_err(|error| format!("failed to migrate terminal capabilities: {error}"))
}

fn upgrade_sftp_remote_orphans(conn: &mut Connection) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|error| format!("failed to start sftp orphans migration: {error}"))?;
    let version: i32 = tx
        .query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })
        .map_err(|error| format!("failed to read schema version before v7 migration: {error}"))?;
    if version == 6 {
        tx.execute_batch(SCHEMA_SFTP_REMOTE_ORPHANS)
            .map_err(|error| format!("failed to migrate sftp remote orphans table: {error}"))?;
    }
    tx.commit()
        .map_err(|error| format!("failed to commit sftp orphans migration: {error}"))
}

fn upgrade_auto_auth_method(conn: &mut Connection) -> Result<(), String> {
    conn.pragma_update(None, "foreign_keys", false)
        .map_err(|error| error.to_string())?;
    let migration = (|| -> Result<(), rusqlite::Error> {
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let version: i32 = tx.query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })?;
        if version == 7 {
            tx.execute_batch(SCHEMA_AUTO_AUTH_METHOD)?;
        }
        let has_violation = tx.prepare("PRAGMA foreign_key_check")?.exists([])?;
        if has_violation {
            return Err(rusqlite::Error::InvalidQuery);
        }
        tx.commit()
    })();
    let restored = conn.pragma_update(None, "foreign_keys", true);
    migration
        .and(restored)
        .map_err(|error| format!("failed to migrate auto auth method: {error}"))
}

fn upgrade_agent_memory(conn: &mut Connection) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|error| format!("failed to start agent memory migration: {error}"))?;
    let version: i32 = tx
        .query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })
        .map_err(|error| format!("failed to read schema version before v9 migration: {error}"))?;
    if version == 8 {
        tx.execute_batch(SCHEMA_AGENT_MEMORY)
            .map_err(|error| format!("failed to migrate agent memory table: {error}"))?;
    }
    tx.commit()
        .map_err(|error| format!("failed to commit agent memory migration: {error}"))
}

fn upgrade_profile_approval_rules(conn: &mut Connection) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|error| format!("failed to start profile approval rules migration: {error}"))?;
    let version: i32 = tx
        .query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })
        .map_err(|error| format!("failed to read schema version before v10 migration: {error}"))?;
    if version == 9 {
        tx.execute_batch(SCHEMA_PROFILE_APPROVAL_RULES)
            .map_err(|error| format!("failed to migrate profile approval rules table: {error}"))?;
    }
    tx.commit()
        .map_err(|error| format!("failed to commit profile approval rules migration: {error}"))
}

fn upgrade_agent_session_digests(conn: &mut Connection) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|error| format!("failed to start agent session digests migration: {error}"))?;
    let version: i32 = tx
        .query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })
        .map_err(|error| format!("failed to read schema version before v11 migration: {error}"))?;
    if version == 10 {
        tx.execute_batch(SCHEMA_AGENT_SESSION_DIGESTS)
            .map_err(|error| format!("failed to migrate agent session digests table: {error}"))?;
    }
    tx.commit()
        .map_err(|error| format!("failed to commit agent session digests migration: {error}"))
}

fn upgrade_llm_usage(conn: &mut Connection) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|error| format!("failed to start llm usage migration: {error}"))?;
    let version: i32 = tx
        .query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })
        .map_err(|error| format!("failed to read schema version before v12 migration: {error}"))?;
    if version == 11 {
        tx.execute_batch(SCHEMA_LLM_USAGE)
            .map_err(|error| format!("failed to migrate llm usage tables: {error}"))?;
    }
    tx.commit()
        .map_err(|error| format!("failed to commit llm usage migration: {error}"))
}

#[derive(Clone)]
pub(crate) struct Database {
    conn: Arc<Mutex<Connection>>,
}

impl Database {
    /// Dedicated LLM document commit with compare-and-swap revision control.
    pub(crate) fn commit_llm_routes(
        &self,
        expected: Option<u64>,
        document: &str,
    ) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let current: Option<String> = tx
            .query_row(
                "SELECT value FROM preferences WHERE key='llm.routes.v1'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let revision = current
            .as_ref()
            .map(|raw| serde_json::from_str::<serde_json::Value>(raw).map_err(|e| e.to_string()))
            .transpose()?
            .and_then(|v| v["revision"].as_u64());
        if revision != expected {
            return Err("REVISION_CONFLICT".into());
        }
        tx.execute("INSERT INTO preferences (key,value) VALUES ('llm.routes.v1',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [document]).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    }
    pub(crate) fn open(db_path: &Path) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create database directory: {e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
                    .map_err(|e| format!("failed to secure database directory: {e}"))?;
            }
        }
        let conn =
            Connection::open(db_path).map_err(|e| format!("failed to open database: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(db_path, std::fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("failed to secure database file: {e}"))?;
        }
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA journal_size_limit=67108864; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;",
        )
            .map_err(|e| format!("failed to set pragmas: {e}"))?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.initialize_or_validate_schema()?;
        Ok(db)
    }

    fn initialize_or_validate_schema(&self) -> Result<(), String> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;

        let has_schema_table: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version')",
                [],
                |row| row.get(0),
            )
            .map_err(|e| format!("failed to inspect database schema: {e}"))?;
        if !has_schema_table {
            let user_table_count: i32 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|e| format!("failed to inspect database tables: {e}"))?;
            if user_table_count != 0 {
                return Err("unsupported unversioned database schema".into());
            }
            let tx = conn
                .transaction()
                .map_err(|e| format!("failed to start database initialization: {e}"))?;
            tx.execute_batch(SCHEMA_VERSION_TABLE)
                .and_then(|_| tx.execute_batch(SCHEMA_INITIAL))
                .and_then(|_| tx.execute_batch("INSERT INTO schema_version (version) VALUES (1);"))
                .and_then(|_| tx.execute_batch(SCHEMA_PROFILE_SUDO_POLICY))
                .and_then(|_| tx.execute_batch(SCHEMA_RESTRICTED_SUDO_RUNNER))
                .and_then(|_| tx.execute_batch(SCHEMA_REMOTE_SANDBOX))
                .and_then(|_| tx.execute_batch(SCHEMA_SANDBOX_HISTORY))
                .map_err(|e| format!("failed to initialize database schema: {e}"))?;
            tx.commit()
                .map_err(|e| format!("failed to commit database initialization: {e}"))?;
            upgrade_terminal_capabilities(&mut conn)?;
            upgrade_sftp_remote_orphans(&mut conn)?;
            upgrade_auto_auth_method(&mut conn)?;
            upgrade_agent_memory(&mut conn)?;
            upgrade_profile_approval_rules(&mut conn)?;
            upgrade_agent_session_digests(&mut conn)?;
            return upgrade_llm_usage(&mut conn);
        }

        let versions = conn
            .prepare("SELECT version FROM schema_version ORDER BY version")
            .map_err(|e| format!("failed to inspect database schema version: {e}"))?
            .query_map([], |row| row.get::<_, i32>(0))
            .map_err(|e| format!("failed to query database schema version: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to read database schema version: {e}"))?;
        if let Some(version) = versions
            .iter()
            .find(|version| **version > CURRENT_SCHEMA_VERSION)
        {
            return Err(format!(
                "unsupported database schema version {version}; latest supported version is {CURRENT_SCHEMA_VERSION}"
            ));
        }
        if matches!(versions.as_slice(), [1] | [1, 2] | [1, 2, 3] | [1, 2, 3, 4]) {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            if versions == [1] {
                tx.execute_batch(SCHEMA_PROFILE_SUDO_POLICY)
                    .map_err(|e| e.to_string())?;
            }
            if versions.len() < 3 {
                tx.execute_batch(SCHEMA_RESTRICTED_SUDO_RUNNER)
                    .map_err(|e| e.to_string())?;
            }
            if versions.len() < 4 {
                tx.execute_batch(SCHEMA_REMOTE_SANDBOX)
                    .map_err(|e| e.to_string())?;
            }
            tx.execute_batch(SCHEMA_SANDBOX_HISTORY)
                .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
            upgrade_terminal_capabilities(&mut conn)?;
            upgrade_sftp_remote_orphans(&mut conn)?;
            upgrade_auto_auth_method(&mut conn)?;
            upgrade_agent_memory(&mut conn)?;
            upgrade_profile_approval_rules(&mut conn)?;
            upgrade_agent_session_digests(&mut conn)?;
            return upgrade_llm_usage(&mut conn);
        }
        if versions == [1, 2, 3, 4, 5] {
            upgrade_terminal_capabilities(&mut conn)?;
            upgrade_sftp_remote_orphans(&mut conn)?;
            upgrade_auto_auth_method(&mut conn)?;
            upgrade_agent_memory(&mut conn)?;
            upgrade_profile_approval_rules(&mut conn)?;
            upgrade_agent_session_digests(&mut conn)?;
            return upgrade_llm_usage(&mut conn);
        }
        if versions == [1, 2, 3, 4, 5, 6] {
            upgrade_sftp_remote_orphans(&mut conn)?;
            upgrade_auto_auth_method(&mut conn)?;
            upgrade_agent_memory(&mut conn)?;
            upgrade_profile_approval_rules(&mut conn)?;
            upgrade_agent_session_digests(&mut conn)?;
            return upgrade_llm_usage(&mut conn);
        }
        if versions == [1, 2, 3, 4, 5, 6, 7] {
            upgrade_auto_auth_method(&mut conn)?;
            upgrade_agent_memory(&mut conn)?;
            upgrade_profile_approval_rules(&mut conn)?;
            upgrade_agent_session_digests(&mut conn)?;
            return upgrade_llm_usage(&mut conn);
        }
        if versions == [1, 2, 3, 4, 5, 6, 7, 8] {
            upgrade_agent_memory(&mut conn)?;
            upgrade_profile_approval_rules(&mut conn)?;
            upgrade_agent_session_digests(&mut conn)?;
            return upgrade_llm_usage(&mut conn);
        }
        if versions == [1, 2, 3, 4, 5, 6, 7, 8, 9] {
            upgrade_profile_approval_rules(&mut conn)?;
            upgrade_agent_session_digests(&mut conn)?;
            return upgrade_llm_usage(&mut conn);
        }
        if versions == [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] {
            upgrade_agent_session_digests(&mut conn)?;
            return upgrade_llm_usage(&mut conn);
        }
        if versions == [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] {
            return upgrade_llm_usage(&mut conn);
        }
        if versions != [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, CURRENT_SCHEMA_VERSION] {
            return Err(format!(
                "invalid database schema version: expected version {CURRENT_SCHEMA_VERSION}"
            ));
        }
        Ok(())
    }

    pub(crate) fn with_connection<T>(
        &self,
        operation: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        operation(&conn)
    }

    pub(crate) fn with_connection_mut<T>(
        &self,
        operation: impl FnOnce(&mut Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        operation(&mut conn)
    }

    // --- Profiles ---

    fn read_profile_sandbox(
        conn: &Connection,
        id: &str,
    ) -> Result<crate::remote_sandbox::ProfileSandbox, String> {
        let (host, port, username, auth, key, jump, revision, raw, was_configured) = conn.query_row(
            "SELECT host, port, username, auth_method, keychain_key_id, jump_host_config, revision, policy_json,
                    COALESCE(was_configured, 0)
             FROM profiles LEFT JOIN profile_sandbox ON profile_id = id WHERE id = ?1",
            [id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, u16>(1)?, r.get::<_, String>(2)?,
                r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?, r.get::<_, Option<String>>(7)?, r.get::<_, bool>(8)?)),
        ).optional().map_err(|e| e.to_string())?.ok_or("SANDBOX_PROFILE_MISSING")?;
        let policy: Option<crate::remote_sandbox::Policy> =
            serde_json::from_str(raw.as_deref().unwrap_or("null"))
                .map_err(|_| "SANDBOX_POLICY_INVALID")?;
        if let Some(policy) = &policy {
            policy.validate()?;
        }
        use sha2::{Digest, Sha256};
        let binding = serde_json::to_vec(&(
            id, &host, port, &username, auth, key, jump, revision, &policy,
        ))
        .map_err(|e| e.to_string())?;
        Ok(crate::remote_sandbox::ProfileSandbox {
            binding: hex::encode(Sha256::digest(binding)),
            host,
            port,
            username,
            policy,
            was_configured,
        })
    }

    pub(crate) fn profile_sandbox(
        &self,
        id: &str,
    ) -> Result<crate::remote_sandbox::ProfileSandbox, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        Self::read_profile_sandbox(&conn, id)
    }

    pub(crate) fn list_profile_sandbox_modes(
        &self,
    ) -> Result<std::collections::HashMap<String, crate::remote_sandbox::Mode>, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let mut stmt = conn
            .prepare(
                "SELECT profile_id, policy_json FROM profile_sandbox WHERE policy_json IS NOT NULL",
            )
            .map_err(|e| format!("failed to query profile sandbox modes: {e}"))?;
        let mut modes = std::collections::HashMap::new();
        let rows = stmt
            .query_map([], |row| {
                let id: String = row.get(0)?;
                let raw: Option<String> = row.get(1)?;
                Ok((id, raw))
            })
            .map_err(|e| format!("failed to map profile sandbox modes: {e}"))?;
        for row in rows {
            let (id, raw) = row.map_err(|e| format!("failed to read profile sandbox mode: {e}"))?;
            if let Some(raw) = raw {
                if let Ok(Some(policy)) =
                    serde_json::from_str::<Option<crate::remote_sandbox::Policy>>(&raw)
                {
                    modes.insert(id, policy.mode);
                }
            }
        }
        Ok(modes)
    }

    pub(crate) fn save_profile_sandbox(
        &self,
        id: &str,
        binding: &str,
        policy: Option<crate::remote_sandbox::Policy>,
    ) -> Result<(), String> {
        if let Some(policy) = &policy {
            policy.validate()?;
        }
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let current = Self::read_profile_sandbox(&conn, id)?;
        if current.binding != binding {
            return Err("SANDBOX_POLICY_CHANGED".into());
        }
        if current.policy == policy {
            return Ok(());
        }
        conn.execute(
            "INSERT INTO profile_sandbox (profile_id, revision, policy_json, was_configured)
             VALUES (?1, ?2, ?3, 1)
             ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision, policy_json=excluded.policy_json, was_configured=1",
            params![id, uuid::Uuid::new_v4().to_string(), serde_json::to_string(&policy).map_err(|e| e.to_string())?],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub(crate) fn append_profile_sandbox_domain(
        &self,
        id: &str,
        domain: &str,
    ) -> Result<crate::remote_sandbox::ProfileSandbox, String> {
        let normalized = crate::agent_runtime::normalize_domain_rule(domain)
            .ok_or_else(|| format!("SANDBOX_NETWORK_INVALID: invalid domain rule '{domain}'"))?;
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let current = Self::read_profile_sandbox(&conn, id)?;
        let mut policy = current.policy.ok_or_else(|| {
            "SANDBOX_POLICY_MISSING: remote sandbox is not configured".to_string()
        })?;
        if policy.is_strict_l3() {
            return Err(
                "SANDBOX_STRICT_LOCKED: strict L3 sandbox does not allow dynamic domain allowlisting"
                    .into(),
            );
        }
        if !policy.uses_lightweight_bwrap() {
            return Err(
                "SANDBOX_NETWORK_UNSUPPORTED: domain allowlist is only applicable to sandbox isolation mode"
                    .into(),
            );
        }
        let mut network = policy.network.unwrap_or_default();
        network.mode = crate::remote_sandbox::RemoteNetworkMode::Allowlist;
        let mut existing = network.normalized_custom_domains();
        if !existing.contains(&normalized) {
            existing.push(normalized);
        }
        network.custom_domains = existing;
        network.validate()?;
        policy.network = Some(network);
        policy.validate()?;
        conn.execute(
            "INSERT INTO profile_sandbox (profile_id, revision, policy_json, was_configured)
             VALUES (?1, ?2, ?3, 1)
             ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision, policy_json=excluded.policy_json, was_configured=1",
            params![id, uuid::Uuid::new_v4().to_string(), serde_json::to_string(&Some(&policy)).map_err(|e| e.to_string())?],
        ).map_err(|e| e.to_string())?;
        Self::read_profile_sandbox(&conn, id)
    }

    pub(crate) fn endpoint_has_sandbox(
        &self,
        host: &str,
        port: u16,
        username: &str,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        Self::read_endpoint_has_sandbox(&conn, host, port, username)
    }

    fn read_endpoint_has_sandbox(
        conn: &Connection,
        host: &str,
        port: u16,
        username: &str,
    ) -> Result<bool, String> {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM profiles p JOIN profile_sandbox s ON s.profile_id=p.id
             WHERE lower(p.host)=lower(?1) AND p.port=?2 AND p.username=?3 AND s.policy_json <> 'null')",
            params![host, port, username], |row| row.get(0),
        ).map_err(|e| e.to_string())
    }

    pub(crate) fn with_unsandboxed_endpoint_dispatch<T>(
        &self,
        host: &str,
        port: u16,
        username: &str,
        send: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        if Self::read_endpoint_has_sandbox(&conn, host, port, username)? {
            return Err("SANDBOX_PROFILE_REQUIRED".into());
        }
        send()
    }

    pub(crate) fn with_sandbox_dispatch<T>(
        &self,
        id: &str,
        binding: &str,
        send: impl FnOnce() -> T,
    ) -> Result<T, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let live = Self::read_profile_sandbox(&conn, id)?;
        if live.binding != binding {
            return Err("SANDBOX_POLICY_CHANGED".into());
        }
        Ok(send())
    }

    fn read_sudo_policy(
        conn: &Connection,
        profile_id: &str,
    ) -> Result<crate::sudo_policy::ProfileSudoPolicy, String> {
        use crate::sudo_policy::ProfileSudoPolicy;
        use sha2::{Digest, Sha256};
        let (host, port, username, auth, key, jump, revision, operations, runner) = conn
            .query_row(
                "SELECT host, port, username, auth_method, keychain_key_id, jump_host_config, revision, operations_json, runner_json
                 FROM profiles LEFT JOIN profile_sudo_policy ON profiles.id = profile_sudo_policy.profile_id
                 WHERE profiles.id=?1",
                [profile_id],
                |row| Ok((
                    row.get::<_, String>(0)?, row.get::<_, u16>(1)?, row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?, row.get::<_, Option<String>>(4)?, row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?, row.get::<_, Option<String>>(7)?,
                    row.get::<_, Option<String>>(8)?,
                )),
            ).optional().map_err(|e| e.to_string())?.ok_or("SSH profile no longer exists")?;
        let binding = serde_json::to_vec(&(profile_id, &host, port, &username, auth, key, &jump))
            .map_err(|e| e.to_string())?;
        let managed_by_other_profile: Option<String> = conn
            .query_row(
                "SELECT p.name FROM profiles p JOIN profile_sudo_policy s ON p.id=s.profile_id
                 WHERE p.id != ?1
                 AND lower(p.host)=lower(?2)
                 AND (s.runner_json IS NOT NULL OR json_array_length(s.operations_json) > 0)
                 AND ((p.port=?3 AND p.username=?4) OR
                     (json_extract(s.runner_json,'$.port')=?3 AND json_extract(s.runner_json,'$.username')=?4))
                 ORDER BY p.name LIMIT 1",
                params![profile_id, &host, port, &username],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(ProfileSudoPolicy {
            profile_binding: hex::encode(Sha256::digest(binding)),
            host,
            port,
            username,
            jump_host_config: jump,
            revision,
            runner: runner
                .as_deref()
                .map(serde_json::from_str)
                .transpose()
                .map_err(|_| "SSH elevation runner is invalid")?,
            operations: operations
                .as_deref()
                .map(serde_json::from_str)
                .transpose()
                .map_err(|_| "SSH elevation policy is invalid")?
                .unwrap_or_default(),
            managed_by_other_profile,
        })
    }

    pub(crate) fn profile_sudo_policy(
        &self,
        profile_id: &str,
    ) -> Result<crate::sudo_policy::ProfileSudoPolicy, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        Self::read_sudo_policy(&conn, profile_id)
    }

    pub(crate) fn save_profile_sudo_policy(
        &self,
        profile_id: &str,
        input: crate::sudo_policy::SaveProfileSudoPolicy,
    ) -> Result<(), String> {
        let operations = crate::sudo_policy::validate_operations(input.operations)?;
        let operations_json = serde_json::to_string(&operations).map_err(|e| e.to_string())?;
        let mut conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let current = Self::read_sudo_policy(&tx, profile_id)?;
        if current.profile_binding != input.profile_binding || current.revision != input.revision {
            return Err("AGENT_SUDO_POLICY_CHANGED".into());
        }
        if current.username.trim().eq_ignore_ascii_case("root") && !operations.is_empty() {
            return Err("AGENT_SUDO_ROOT_UNSUPPORTED".into());
        }
        if let Some(runner) = &input.runner {
            runner.validate(&current)?;
        }
        let runner_json = input
            .runner
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO profile_sudo_policy (profile_id, revision, operations_json, runner_json) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision, operations_json=excluded.operations_json, runner_json=excluded.runner_json",
            params![profile_id, uuid::Uuid::new_v4().to_string(), operations_json, runner_json],
        ).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    }

    pub(crate) fn with_sudo_dispatch<T>(
        &self,
        target: &crate::agent_runtime::AgentToolTargetNative,
        arguments: &crate::agent_runtime::ExecCommandArgumentsNative,
        send: impl FnOnce() -> T,
    ) -> Result<T, String> {
        let crate::agent_runtime::AgentToolTargetNative::Remote {
            profile_id: Some(id),
            ..
        } = target
        else {
            return Err("AGENT_SUDO_UNAVAILABLE".into());
        };
        // The mutex is held only during a nonblocking write attempt. Profile
        // edits and the dispatch frame's terminating byte are ordered here.
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let policy = Self::read_sudo_policy(&conn, id)?;
        crate::sudo_policy::verify_policy(&policy, target, arguments)?;
        Ok(send())
    }

    pub(crate) fn is_managed_sudo_account(
        &self,
        host: &str,
        port: u16,
        username: &str,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM profiles p JOIN profile_sudo_policy s ON p.id=s.profile_id
             WHERE lower(p.host)=lower(?1)
             AND (s.runner_json IS NOT NULL OR json_array_length(s.operations_json) > 0)
             AND ((p.port=?2 AND p.username=?3) OR
                 (json_extract(s.runner_json,'$.port')=?2 AND json_extract(s.runner_json,'$.username')=?3)))",
            params![host, port, username], |row| row.get(0),
        ).map_err(|e| e.to_string())
    }

    pub(crate) fn list_profiles(&self) -> Result<Vec<crate::models::ProfileRow>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, host, port, username, auth_method, \
                 keychain_key_id, jump_host_config, organization_json, created_at, updated_at \
                 FROM profiles ORDER BY name",
            )
            .map_err(|e| format!("failed to prepare list_profiles: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(crate::models::ProfileRow {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    host: row.get(2)?,
                    port: row.get(3)?,
                    username: row.get(4)?,
                    auth_method: {
                        let s: String = row.get(5)?;
                        match s.as_str() {
                            "auto" => crate::models::ProfileAuthMethod::Auto,
                            "password" => crate::models::ProfileAuthMethod::Password,
                            "key" => crate::models::ProfileAuthMethod::Key,
                            "agent" => crate::models::ProfileAuthMethod::Agent,
                            "keyboardInteractive" => {
                                crate::models::ProfileAuthMethod::KeyboardInteractive
                            }
                            other => {
                                return Err(rusqlite::Error::FromSqlConversionFailure(
                                    5,
                                    rusqlite::types::Type::Text,
                                    Box::new(std::io::Error::new(
                                        std::io::ErrorKind::InvalidData,
                                        format!("unknown auth_method: {other}"),
                                    )),
                                ))
                            }
                        }
                    },
                    keychain_key_id: row.get(6)?,
                    jump_host_config: row.get(7)?,
                    organization_json: row.get(8)?,
                    created_at: row.get(9)?,
                    updated_at: row.get(10)?,
                })
            })
            .map_err(|e| format!("failed to query profiles: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to collect profiles: {e}"))
    }

    pub(crate) fn get_profile(
        &self,
        id: &str,
    ) -> Result<Option<crate::models::ProfileRow>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let row = conn
            .query_row(
                "SELECT id, name, host, port, username, auth_method, \
                 keychain_key_id, jump_host_config, organization_json, created_at, updated_at \
                 FROM profiles WHERE id = ?1",
                params![id],
                |row| {
                    Ok(crate::models::ProfileRow {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        host: row.get(2)?,
                        port: row.get(3)?,
                        username: row.get(4)?,
                        auth_method: {
                            let s: String = row.get(5)?;
                            match s.as_str() {
                                "auto" => crate::models::ProfileAuthMethod::Auto,
                                "password" => crate::models::ProfileAuthMethod::Password,
                                "key" => crate::models::ProfileAuthMethod::Key,
                                "agent" => crate::models::ProfileAuthMethod::Agent,
                                "keyboardInteractive" => {
                                    crate::models::ProfileAuthMethod::KeyboardInteractive
                                }
                                other => Err(rusqlite::Error::FromSqlConversionFailure(
                                    5,
                                    rusqlite::types::Type::Text,
                                    Box::new(std::io::Error::new(
                                        std::io::ErrorKind::InvalidData,
                                        format!("unknown auth_method: {other}"),
                                    )),
                                ))?,
                            }
                        },
                        keychain_key_id: row.get(6)?,
                        jump_host_config: row.get(7)?,
                        organization_json: row.get(8)?,
                        created_at: row.get(9)?,
                        updated_at: row.get(10)?,
                    })
                },
            )
            .optional()
            .map_err(|e| format!("failed to get profile: {e}"))?;
        Ok(row)
    }

    pub(crate) fn insert_profile(&self, profile: &crate::models::ProfileRow) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute(
            "INSERT INTO profiles (id, name, host, port, username, auth_method, \
             keychain_key_id, jump_host_config, organization_json, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                profile.id,
                profile.name,
                profile.host,
                profile.port,
                profile.username,
                profile.auth_method.as_str(),
                profile.keychain_key_id,
                profile.jump_host_config,
                profile.organization_json,
                profile.created_at,
                profile.updated_at,
            ],
        )
        .map(|_| ())
        .map_err(|e| format!("failed to insert profile: {e}"))
    }

    pub(crate) fn update_profile(
        &self,
        id: &str,
        profile: &crate::models::ProfileRow,
    ) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let rows = conn
            .execute(
                "UPDATE profiles SET name=?2, host=?3, port=?4, username=?5, auth_method=?6, \
                 keychain_key_id=?7, jump_host_config=?8, \
                 organization_json=?9, created_at=?10, updated_at=?11 WHERE id=?1",
                params![
                    id,
                    profile.name,
                    profile.host,
                    profile.port,
                    profile.username,
                    profile.auth_method.as_str(),
                    profile.keychain_key_id,
                    profile.jump_host_config,
                    profile.organization_json,
                    profile.created_at,
                    profile.updated_at,
                ],
            )
            .map_err(|e| format!("failed to update profile: {e}"))?;
        if rows == 0 {
            return Err(format!("profile {id} not found"));
        }
        Ok(())
    }

    pub(crate) fn delete_profile(&self, id: &str) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute("DELETE FROM profiles WHERE id=?1", params![id])
            .map_err(|e| format!("failed to delete profile: {e}"))?;
        Ok(())
    }

    // --- Key credentials ---

    pub(crate) fn list_key_credentials(
        &self,
    ) -> Result<Vec<crate::models::KeyCredentialSummary>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let mut stmt = conn
            .prepare(
                "SELECT id, label, COALESCE(key_type, 'unknown'), kind, service, public_key, updated_at FROM key_credentials ORDER BY label",
            )
            .map_err(|e| format!("failed to prepare list_key_credentials: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                let kind: String = row.get(3)?;
                let public_key: Option<String> = row.get(5)?;
                let fingerprint = public_key
                    .as_deref()
                    .and_then(|key| ssh_key::PublicKey::from_openssh(key).ok())
                    .map(|key| key.fingerprint(ssh_key::HashAlg::Sha256).to_string());
                Ok(crate::models::KeyCredentialSummary {
                    id: row.get(0)?,
                    label: row.get(1)?,
                    key_type: row.get(2)?,
                    kind: match kind.as_str() {
                        "password" => crate::models::KeyCredentialKind::Password,
                        _ => crate::models::KeyCredentialKind::KeyFile,
                    },
                    service: row.get(4)?,
                    public_key,
                    fingerprint,
                    updated_at: row.get(6)?,
                })
            })
            .map_err(|e| format!("failed to query key_credentials: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to collect key_credentials: {e}"))
    }

    pub(crate) fn upsert_key_credential(
        &self,
        id: &str,
        label: &str,
        key_type: &str,
        kind: &str,
        service: &str,
        public_key: Option<&str>,
        certificate: Option<&str>,
        updated_at: i64,
    ) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute(
            "INSERT INTO key_credentials (id, label, key_type, kind, service, public_key, certificate, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
             ON CONFLICT(id) DO UPDATE SET label=excluded.label, key_type=excluded.key_type, kind=excluded.kind, service=excluded.service, public_key=excluded.public_key, certificate=excluded.certificate, updated_at=excluded.updated_at",
            params![id, label, key_type, kind, service, public_key, certificate, updated_at],
        )
        .map_err(|e| format!("failed to upsert key credential: {e}"))?;
        Ok(())
    }

    pub(crate) fn delete_key_credential(&self, id: &str) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute("DELETE FROM key_credentials WHERE id=?1", params![id])
            .map_err(|e| format!("failed to delete key credential: {e}"))?;
        Ok(())
    }

    pub(crate) fn delete_key_credential_metadata(
        &self,
        id: &str,
        service: &str,
    ) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute(
            "DELETE FROM key_credentials WHERE id=?1 AND service=?2",
            params![id, service],
        )
        .map_err(|e| format!("failed to delete key credential metadata: {e}"))?;
        Ok(())
    }

    pub(crate) fn key_credential_service(&self, id: &str) -> Result<Option<String>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.query_row(
            "SELECT service FROM key_credentials WHERE id=?1",
            params![id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("failed to retrieve key credential service: {e}"))
    }

    pub(crate) fn list_profiles_referencing_key(
        &self,
        key_id: &str,
    ) -> Result<Vec<String>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let mut stmt = conn
            .prepare("SELECT id, keychain_key_id, jump_host_config FROM profiles")
            .map_err(|e| format!("failed to prepare list_profiles_referencing_key: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| format!("failed to query profiles referencing key: {e}"))?;
        let rows = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to collect profiles referencing key: {e}"))?;
        Ok(rows
            .into_iter()
            .filter_map(|(id, main_key_id, jump_host_config)| {
                let jump_matches = jump_host_config
                    .as_deref()
                    .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok())
                    .and_then(|jump| {
                        jump.get("keychainKeyId")
                            .and_then(|value| value.as_str())
                            .map(str::to_owned)
                    })
                    .is_some_and(|jump_key_id| jump_key_id == key_id);
                (main_key_id.as_deref() == Some(key_id) || jump_matches).then_some(id)
            })
            .collect())
    }

    pub(crate) fn clear_keychain_key_id_references(&self, key_id: &str) -> Result<usize, String> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("failed to start key reference cleanup transaction: {e}"))?;
        let mut updated = tx
            .execute(
                "UPDATE profiles SET keychain_key_id = NULL, updated_at = ?2 WHERE keychain_key_id = ?1",
                params![key_id, current_timestamp_ms()],
            )
            .map_err(|e| format!("failed to clear keychain key references: {e}"))?;
        let mut stmt = tx
            .prepare("SELECT id, jump_host_config FROM profiles WHERE jump_host_config IS NOT NULL")
            .map_err(|e| format!("failed to prepare jump-host key cleanup: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("failed to query jump-host key references: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to collect jump-host key references: {e}"))?;
        drop(stmt);
        for (profile_id, json) in rows {
            let Ok(mut jump) = serde_json::from_str::<serde_json::Value>(&json) else {
                continue;
            };
            if jump.get("keychainKeyId").and_then(|value| value.as_str()) != Some(key_id) {
                continue;
            }
            if let Some(object) = jump.as_object_mut() {
                object.remove("keychainKeyId");
            }
            tx.execute(
                "UPDATE profiles SET jump_host_config=?2, updated_at=?3 WHERE id=?1",
                params![profile_id, jump.to_string(), current_timestamp_ms()],
            )
            .map_err(|e| format!("failed to clear jump-host key reference: {e}"))?;
            updated += 1;
        }
        tx.commit()
            .map_err(|e| format!("failed to commit key reference cleanup: {e}"))?;
        Ok(updated)
    }

    // --- Preferences ---

    fn read_agent_sandbox_enabled(conn: &Connection) -> Result<bool, String> {
        let preference = conn
            .query_row(
                "SELECT value FROM preferences WHERE key=?1",
                [AGENT_SANDBOX_ENABLED_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        Ok(preference.as_deref() == Some("true"))
    }

    pub(crate) fn agent_sandbox_enabled(&self) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        Self::read_agent_sandbox_enabled(&conn)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn agent_sandbox_network_policy(
        &self,
    ) -> Result<crate::agent_runtime::SandboxNetworkPolicy, String> {
        use crate::agent_runtime::{SandboxNetworkMode, SandboxNetworkPolicy};
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let raw_mode = conn
            .query_row(
                "SELECT value FROM preferences WHERE key=?1",
                [AGENT_SANDBOX_NETWORK_MODE_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let mode_str = raw_mode
            .as_deref()
            .map(|raw| raw.trim().trim_matches('"'))
            .unwrap_or("blocked");
        let mode = match mode_str {
            "devRegistries" => SandboxNetworkMode::DevRegistries,
            "customAllowlist" => SandboxNetworkMode::CustomAllowlist,
            _ => SandboxNetworkMode::Blocked,
        };
        if mode != SandboxNetworkMode::CustomAllowlist {
            return Ok(SandboxNetworkPolicy {
                mode,
                custom_domains: Vec::new(),
            });
        }
        let raw_list = conn
            .query_row(
                "SELECT value FROM preferences WHERE key=?1",
                [AGENT_SANDBOX_NETWORK_ALLOWLIST_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let custom_domains = raw_list
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
            .unwrap_or_default();
        Ok(SandboxNetworkPolicy {
            mode,
            custom_domains,
        })
    }

    pub(crate) fn vim_bridge_auto_attach(&self) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let preference = conn
            .query_row(
                "SELECT value FROM preferences WHERE key=?1",
                [VIM_BRIDGE_AUTO_ATTACH_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        Ok(preference.as_deref() == Some("true"))
    }

    pub(crate) fn agent_memory_auto_host_facts_enabled(&self) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let preference = conn
            .query_row(
                "SELECT value FROM preferences WHERE key=?1",
                [AGENT_MEMORY_AUTO_HOST_FACTS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        Ok(preference.as_deref() != Some("false"))
    }

    pub(crate) fn agent_memory_proposals_enabled(&self) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        let preference = conn
            .query_row(
                "SELECT value FROM preferences WHERE key=?1",
                [AGENT_MEMORY_PROPOSALS_ENABLED_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        Ok(preference.as_deref() != Some("false"))
    }

    pub(crate) fn set_agent_memory_settings(
        &self,
        auto_host_facts: bool,
        proposals_enabled: bool,
    ) -> Result<(), String> {
        self.save_preferences(&[
            (
                AGENT_MEMORY_AUTO_HOST_FACTS_KEY.into(),
                auto_host_facts.to_string(),
            ),
            (
                AGENT_MEMORY_PROPOSALS_ENABLED_KEY.into(),
                proposals_enabled.to_string(),
            ),
        ])
    }

    pub(crate) fn require_agent_sandbox_enabled(&self) -> Result<(), String> {
        if self.agent_sandbox_enabled()? {
            Ok(())
        } else {
            Err(AGENT_SANDBOX_DISABLED.into())
        }
    }

    #[cfg(test)]
    pub(crate) fn set_agent_sandbox_enabled(&self, enabled: bool) -> Result<(), String> {
        self.save_preferences(&[(AGENT_SANDBOX_ENABLED_KEY.into(), enabled.to_string())])
    }

    #[cfg(any(windows, target_os = "macos", all(test, target_os = "linux")))]
    pub(crate) fn with_local_sandbox_dispatch<T>(
        &self,
        send: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let conn = self.conn.lock().map_err(|_| "database lock unavailable")?;
        if !Self::read_agent_sandbox_enabled(&conn)? {
            return Err(AGENT_SANDBOX_DISABLED.into());
        }
        send()
    }

    pub(crate) fn load_preferences(&self) -> Result<Vec<(String, String)>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let mut stmt = conn
            .prepare("SELECT key, value FROM preferences")
            .map_err(|e| format!("failed to prepare load_preferences: {e}"))?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| format!("failed to query preferences: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to collect preferences: {e}"))
    }

    pub(crate) fn save_preferences(&self, entries: &[(String, String)]) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        for (key, value) in entries {
            conn.execute(
                "INSERT INTO preferences (key, value) VALUES (?1, ?2) \
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![key, value],
            )
            .map_err(|e| format!("failed to save preference {key}: {e}"))?;
        }
        Ok(())
    }

    pub(crate) fn delete_preferences(&self, keys: &[String]) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        for key in keys {
            conn.execute("DELETE FROM preferences WHERE key=?1", [key])
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    // --- Recent Profiles ---

    pub(crate) fn list_recent_profiles(&self) -> Result<Vec<String>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let mut stmt = conn
            .prepare("SELECT profile_id FROM recent_profiles ORDER BY sort_order ASC")
            .map_err(|e| format!("failed to prepare list_recent_profiles: {e}"))?;
        let rows = stmt
            .query_map([], |row| row.get(0))
            .map_err(|e| format!("failed to query recent_profiles: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to collect recent_profiles: {e}"))
    }

    pub(crate) fn touch_recent_profile(&self, profile_id: &str) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;

        // Shift all existing entries down to make room at position 0
        conn.execute("UPDATE recent_profiles SET sort_order = sort_order + 1", [])
            .map_err(|e| format!("failed to shift recent_profiles: {e}"))?;

        // Upsert at position 0
        conn.execute(
            "INSERT INTO recent_profiles (profile_id, sort_order) VALUES (?1, 0) \
             ON CONFLICT(profile_id) DO UPDATE SET sort_order=0",
            params![profile_id],
        )
        .map_err(|e| format!("failed to touch recent_profile: {e}"))?;

        // Prune to max 10
        conn.execute("DELETE FROM recent_profiles WHERE sort_order >= 10", [])
            .map_err(|e| format!("failed to prune recent_profiles: {e}"))?;

        Ok(())
    }

    pub(crate) fn remove_recent_profile(&self, profile_id: &str) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute(
            "DELETE FROM recent_profiles WHERE profile_id=?1",
            params![profile_id],
        )
        .map_err(|e| format!("failed to remove recent_profile: {e}"))?;
        Ok(())
    }

    // --- SFTP Bookmarks ---

    pub(crate) fn list_sftp_bookmarks(
        &self,
        host: &str,
        port: u16,
        username: &str,
    ) -> Result<Vec<crate::models::SftpBookmarkRow>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let mut stmt = conn
            .prepare(
                "SELECT id, host, port, username, path, side, label, created_at \
                 FROM sftp_bookmarks WHERE host=?1 AND port=?2 AND username=?3 \
                 ORDER BY created_at ASC",
            )
            .map_err(|e| format!("failed to prepare list_sftp_bookmarks: {e}"))?;
        let rows = stmt
            .query_map(params![host, port, username], |row| {
                Ok(crate::models::SftpBookmarkRow {
                    id: row.get(0)?,
                    host: row.get(1)?,
                    port: row.get(2)?,
                    username: row.get(3)?,
                    path: row.get(4)?,
                    side: row.get(5)?,
                    label: row.get(6)?,
                    created_at: row.get(7)?,
                })
            })
            .map_err(|e| format!("failed to query sftp_bookmarks: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to collect sftp_bookmarks: {e}"))
    }

    pub(crate) fn insert_sftp_bookmark(
        &self,
        bookmark: &crate::models::SftpBookmarkRow,
    ) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute(
            "INSERT INTO sftp_bookmarks (id, host, port, username, path, side, label, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                bookmark.id,
                bookmark.host,
                bookmark.port,
                bookmark.username,
                bookmark.path,
                bookmark.side,
                bookmark.label,
                bookmark.created_at,
            ],
        )
        .map(|_| ())
        .map_err(|e| format!("failed to insert sftp_bookmark: {e}"))
    }

    pub(crate) fn delete_sftp_bookmark(&self, id: &str) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute("DELETE FROM sftp_bookmarks WHERE id=?1", params![id])
            .map_err(|e| format!("failed to delete sftp_bookmark: {e}"))?;
        Ok(())
    }

    // --- Terminal Workspace ---

    pub(crate) fn load_terminal_workspace(&self) -> Result<Option<String>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.query_row(
            "SELECT sessions_json FROM terminal_workspace WHERE id=1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("failed to load terminal workspace: {e}"))
    }

    pub(crate) fn save_terminal_workspace(&self, sessions_json: &str) -> Result<(), String> {
        validate_terminal_workspace(sessions_json)?;
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute(
            "INSERT INTO terminal_workspace (id, sessions_json, updated_at) \
             VALUES (1, ?1, ?2) \
             ON CONFLICT(id) DO UPDATE SET \
             sessions_json=excluded.sessions_json, updated_at=excluded.updated_at",
            params![sessions_json, current_timestamp_ms()],
        )
        .map(|_| ())
        .map_err(|e| format!("failed to save terminal workspace: {e}"))
    }

    pub(crate) fn clear_terminal_workspace(&self) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute("DELETE FROM terminal_workspace WHERE id=1", [])
            .map(|_| ())
            .map_err(|e| format!("failed to clear terminal workspace: {e}"))
    }

    // --- SFTP Workspace ---

    pub(crate) fn load_sftp_workspace(&self) -> Result<Option<String>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.query_row(
            "SELECT workspace_json FROM sftp_workspace WHERE id=1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("failed to load SFTP workspace: {e}"))
    }

    pub(crate) fn save_sftp_workspace(&self, workspace_json: &str) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute(
            "INSERT INTO sftp_workspace (id, workspace_json, updated_at) \
             VALUES (1, ?1, ?2) \
             ON CONFLICT(id) DO UPDATE SET \
             workspace_json=excluded.workspace_json, updated_at=excluded.updated_at",
            params![workspace_json, current_timestamp_ms()],
        )
        .map(|_| ())
        .map_err(|e| format!("failed to save SFTP workspace: {e}"))
    }

    pub(crate) fn clear_sftp_workspace(&self) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute("DELETE FROM sftp_workspace WHERE id=1", [])
            .map(|_| ())
            .map_err(|e| format!("failed to clear SFTP workspace: {e}"))
    }

    // --- SFTP Remote Orphan Journal ---

    pub(crate) fn record_sftp_remote_orphan(
        &self,
        host_key: &str,
        remote_path: &str,
        kind: SftpRemoteOrphanKind,
    ) -> Result<(), String> {
        self.record_sftp_remote_orphan_at(host_key, remote_path, kind, current_timestamp_ms())
    }

    pub(crate) fn record_sftp_remote_orphan_at(
        &self,
        host_key: &str,
        remote_path: &str,
        kind: SftpRemoteOrphanKind,
        now_ms: i64,
    ) -> Result<(), String> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("failed to start orphan journal transaction: {e}"))?;
        tx.execute(
            "INSERT INTO sftp_remote_orphans (host_key, remote_path, kind, created_at) \
             VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(host_key, remote_path) DO UPDATE SET \
             kind=excluded.kind, created_at=excluded.created_at, \
             last_attempt_at=NULL, attempt_count=0",
            params![host_key, remote_path, kind.as_str(), now_ms],
        )
        .map_err(|e| format!("failed to record SFTP remote orphan: {e}"))?;
        let host_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM sftp_remote_orphans WHERE host_key = ?1",
                params![host_key],
                |row| row.get(0),
            )
            .map_err(|e| format!("failed to count per-host SFTP remote orphans: {e}"))?;
        if host_count > MAX_SFTP_ORPHANS_PER_HOST {
            tx.execute(
                "DELETE FROM sftp_remote_orphans \
                 WHERE host_key = ?1 AND id NOT IN ( \
                     SELECT id FROM sftp_remote_orphans \
                     WHERE host_key = ?1 \
                     ORDER BY created_at DESC, id DESC \
                     LIMIT ?2 \
                 )",
                params![host_key, MAX_SFTP_ORPHANS_PER_HOST],
            )
            .map_err(|e| format!("failed to trim per-host SFTP remote orphans: {e}"))?;
        }
        let total_count: i64 = tx
            .query_row("SELECT COUNT(*) FROM sftp_remote_orphans", [], |row| {
                row.get(0)
            })
            .map_err(|e| format!("failed to count global SFTP remote orphans: {e}"))?;
        if total_count > MAX_SFTP_ORPHANS_GLOBAL {
            tx.execute(
                "DELETE FROM sftp_remote_orphans \
                 WHERE id NOT IN ( \
                     SELECT id FROM sftp_remote_orphans \
                     ORDER BY created_at DESC, id DESC \
                     LIMIT ?1 \
                 )",
                params![MAX_SFTP_ORPHANS_GLOBAL],
            )
            .map_err(|e| format!("failed to trim global SFTP remote orphans: {e}"))?;
        }
        tx.commit()
            .map_err(|e| format!("failed to commit SFTP remote orphan record: {e}"))
    }

    pub(crate) fn remove_sftp_remote_orphan(
        &self,
        host_key: &str,
        remote_path: &str,
    ) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute(
            "DELETE FROM sftp_remote_orphans WHERE host_key = ?1 AND remote_path = ?2",
            params![host_key, remote_path],
        )
        .map(|_| ())
        .map_err(|e| format!("failed to remove SFTP remote orphan: {e}"))
    }

    pub(crate) fn has_sftp_remote_orphans(&self, host_key: &str) -> Result<bool, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sftp_remote_orphans WHERE host_key = ?1)",
            params![host_key],
            |row| row.get(0),
        )
        .map_err(|e| format!("failed to inspect SFTP remote orphans: {e}"))
    }

    pub(crate) fn list_sftp_remote_orphans(
        &self,
        host_key: &str,
        limit: usize,
    ) -> Result<Vec<SftpRemoteOrphanRow>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let mut stmt = conn
            .prepare(
                "SELECT host_key, remote_path, kind, created_at, last_attempt_at, attempt_count \
                 FROM sftp_remote_orphans \
                 WHERE host_key = ?1 \
                 ORDER BY created_at ASC, id ASC \
                 LIMIT ?2",
            )
            .map_err(|e| format!("failed to prepare SFTP remote orphans query: {e}"))?;
        let rows = stmt
            .query_map(params![host_key, limit as i64], |row| {
                let kind_raw: String = row.get(2)?;
                Ok(SftpRemoteOrphanRow {
                    host_key: row.get(0)?,
                    remote_path: row.get(1)?,
                    kind: SftpRemoteOrphanKind::from_str(&kind_raw)?,
                    created_at: row.get(3)?,
                    last_attempt_at: row.get(4)?,
                    attempt_count: row.get(5)?,
                })
            })
            .map_err(|e| format!("failed to query SFTP remote orphans: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to decode SFTP remote orphans: {e}"))?;
        Ok(rows)
    }

    pub(crate) fn mark_sftp_remote_orphan_attempt(
        &self,
        host_key: &str,
        remote_path: &str,
        max_attempts: i64,
        max_age_ms: i64,
    ) -> Result<(), String> {
        self.mark_sftp_remote_orphan_attempt_at(
            host_key,
            remote_path,
            max_attempts,
            max_age_ms,
            current_timestamp_ms(),
        )
    }

    pub(crate) fn mark_sftp_remote_orphan_attempt_at(
        &self,
        host_key: &str,
        remote_path: &str,
        max_attempts: i64,
        max_age_ms: i64,
        now_ms: i64,
    ) -> Result<(), String> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("failed to start orphan attempt transaction: {e}"))?;
        tx.execute(
            "UPDATE sftp_remote_orphans \
             SET attempt_count = attempt_count + 1, last_attempt_at = ?3 \
             WHERE host_key = ?1 AND remote_path = ?2",
            params![host_key, remote_path, now_ms],
        )
        .map_err(|e| format!("failed to update SFTP remote orphan attempt: {e}"))?;
        tx.execute(
            "DELETE FROM sftp_remote_orphans \
             WHERE host_key = ?1 AND remote_path = ?2 \
               AND attempt_count >= ?3 \
               AND (?4 - created_at) >= ?5",
            params![host_key, remote_path, max_attempts, now_ms, max_age_ms],
        )
        .map_err(|e| format!("failed to retire aged SFTP remote orphan: {e}"))?;
        tx.commit()
            .map_err(|e| format!("failed to commit SFTP remote orphan attempt: {e}"))
    }

    // --- Agent Memory ---

    fn read_agent_memory_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgentMemoryRow> {
        Ok(AgentMemoryRow {
            id: row.get(0)?,
            scope: row.get(1)?,
            profile_id: row.get(2)?,
            kind: row.get(3)?,
            fact_key: row.get(4)?,
            content: row.get(5)?,
            reason: row.get(6)?,
            source: row.get(7)?,
            pinned: row.get::<_, i64>(8)? != 0,
            status: row.get(9)?,
            hit_count: row.get(10)?,
            created_at: row.get(11)?,
            updated_at: row.get(12)?,
            verified_at: row.get(13)?,
        })
    }

    pub(crate) fn list_agent_memories(
        &self,
        scope: Option<&str>,
        profile_id: Option<&str>,
        status_filter: Option<&str>,
    ) -> Result<Vec<AgentMemoryRow>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let mut stmt = conn
            .prepare(
                "SELECT id, scope, profile_id, kind, fact_key, content, reason, source,
                        pinned, status, hit_count, created_at, updated_at, verified_at
                 FROM agent_memory_entries
                 WHERE (?1 IS NULL OR scope = ?1)
                   AND (?2 IS NULL OR profile_id = ?2)
                   AND (?3 IS NULL OR status = ?3)
                 ORDER BY pinned DESC, verified_at DESC, updated_at DESC, id ASC",
            )
            .map_err(|e| format!("failed to prepare agent memory query: {e}"))?;
        let rows = stmt
            .query_map(
                params![scope, profile_id, status_filter],
                Self::read_agent_memory_row,
            )
            .map_err(|e| format!("failed to query agent memories: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to read agent memory row: {e}"))?;
        Ok(rows)
    }

    pub(crate) fn get_agent_memory(&self, id: &str) -> Result<Option<AgentMemoryRow>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.query_row(
            "SELECT id, scope, profile_id, kind, fact_key, content, reason, source,
                    pinned, status, hit_count, created_at, updated_at, verified_at
             FROM agent_memory_entries
             WHERE id = ?1",
            [id],
            Self::read_agent_memory_row,
        )
        .optional()
        .map_err(|e| format!("failed to load agent memory {id}: {e}"))
    }

    pub(crate) fn insert_agent_memory(&self, row: &AgentMemoryRow) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute(
            "INSERT INTO agent_memory_entries (
                id, scope, profile_id, kind, fact_key, content, reason, source,
                pinned, status, hit_count, created_at, updated_at, verified_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                row.id,
                row.scope,
                row.profile_id,
                row.kind,
                row.fact_key,
                row.content,
                row.reason,
                row.source,
                if row.pinned { 1_i64 } else { 0_i64 },
                row.status,
                row.hit_count,
                row.created_at,
                row.updated_at,
                row.verified_at,
            ],
        )
        .map_err(|e| format!("failed to insert agent memory: {e}"))?;
        Ok(())
    }

    pub(crate) fn upsert_auto_host_fact(
        &self,
        id: &str,
        profile_id: &str,
        fact_key: &str,
        content: &str,
        max_auto_facts: usize,
        now_ms: i64,
    ) -> Result<UpsertAutoFactOutcome, String> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| format!("failed to start auto host fact transaction: {e}"))?;

        let existing = tx
            .query_row(
                "SELECT id, scope, profile_id, kind, fact_key, content, reason, source,
                        pinned, status, hit_count, created_at, updated_at, verified_at
                 FROM agent_memory_entries
                 WHERE scope = 'profile' AND profile_id = ?1 AND fact_key = ?2 AND status = 'active'",
                params![profile_id, fact_key],
                Self::read_agent_memory_row,
            )
            .optional()
            .map_err(|e| format!("failed to check existing host fact: {e}"))?;

        if let Some(mut row) = existing {
            if row.pinned {
                tx.commit()
                    .map_err(|e| format!("failed to commit pinned fact check: {e}"))?;
                return Ok(UpsertAutoFactOutcome::SkippedPinned { existing: row });
            }
            let previous_content = row.content.clone();
            row.content = content.to_string();
            row.updated_at = now_ms;
            row.verified_at = now_ms;
            tx.execute(
                "UPDATE agent_memory_entries
                 SET content = ?2, updated_at = ?3, verified_at = ?4
                 WHERE id = ?1",
                params![row.id, row.content, row.updated_at, row.verified_at],
            )
            .map_err(|e| format!("failed to update auto host fact: {e}"))?;
            tx.commit()
                .map_err(|e| format!("failed to commit auto host fact update: {e}"))?;
            return Ok(UpsertAutoFactOutcome::Updated {
                entry: row,
                previous_content,
            });
        }

        let auto_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM agent_memory_entries
                 WHERE scope = 'profile' AND profile_id = ?1 AND kind = 'fact'
                   AND source = 'auto' AND pinned = 0 AND status = 'active'",
                [profile_id],
                |row| row.get(0),
            )
            .map_err(|e| format!("failed to count auto host facts: {e}"))?;

        let mut evicted_id = None;
        if auto_count as usize >= max_auto_facts {
            let oldest: Option<String> = tx
                .query_row(
                    "SELECT id FROM agent_memory_entries
                     WHERE scope = 'profile' AND profile_id = ?1 AND kind = 'fact'
                       AND source = 'auto' AND pinned = 0 AND status = 'active'
                     ORDER BY verified_at ASC, updated_at ASC, id ASC
                     LIMIT 1",
                    [profile_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format!("failed to select oldest auto host fact: {e}"))?;
            if let Some(oldest_id) = oldest {
                tx.execute(
                    "DELETE FROM agent_memory_entries WHERE id = ?1",
                    [&oldest_id],
                )
                .map_err(|e| format!("failed to evict oldest auto host fact: {e}"))?;
                evicted_id = Some(oldest_id);
            }
        }

        let entry = AgentMemoryRow {
            id: id.to_string(),
            scope: "profile".into(),
            profile_id: Some(profile_id.to_string()),
            kind: "fact".into(),
            fact_key: Some(fact_key.to_string()),
            content: content.to_string(),
            reason: None,
            source: "auto".into(),
            pinned: false,
            status: "active".into(),
            hit_count: 0,
            created_at: now_ms,
            updated_at: now_ms,
            verified_at: now_ms,
        };
        tx.execute(
            "INSERT INTO agent_memory_entries (
                id, scope, profile_id, kind, fact_key, content, reason, source,
                pinned, status, hit_count, created_at, updated_at, verified_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                entry.id,
                entry.scope,
                entry.profile_id,
                entry.kind,
                entry.fact_key,
                entry.content,
                entry.reason,
                entry.source,
                0_i64,
                entry.status,
                0_i64,
                entry.created_at,
                entry.updated_at,
                entry.verified_at,
            ],
        )
        .map_err(|e| format!("failed to insert auto host fact: {e}"))?;
        tx.commit()
            .map_err(|e| format!("failed to commit auto host fact insert: {e}"))?;
        Ok(UpsertAutoFactOutcome::Inserted { entry, evicted_id })
    }

    pub(crate) fn remove_auto_host_fact(
        &self,
        profile_id: &str,
        fact_key: &str,
    ) -> Result<Option<AgentMemoryRow>, String> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| format!("failed to start auto host fact remove transaction: {e}"))?;
        let existing = tx
            .query_row(
                "SELECT id, scope, profile_id, kind, fact_key, content, reason, source,
                        pinned, status, hit_count, created_at, updated_at, verified_at
                 FROM agent_memory_entries
                 WHERE scope = 'profile' AND profile_id = ?1 AND fact_key = ?2 AND status = 'active'",
                params![profile_id, fact_key],
                Self::read_agent_memory_row,
            )
            .optional()
            .map_err(|e| format!("failed to look up auto host fact for removal: {e}"))?;
        let Some(row) = existing else {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(None);
        };
        if row.pinned {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(None);
        }
        tx.execute("DELETE FROM agent_memory_entries WHERE id = ?1", [&row.id])
            .map_err(|e| format!("failed to delete auto host fact: {e}"))?;
        tx.commit()
            .map_err(|e| format!("failed to commit auto host fact removal: {e}"))?;
        Ok(Some(row))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn update_agent_memory(
        &self,
        id: &str,
        content: Option<&str>,
        scope: Option<&str>,
        profile_id: Option<Option<&str>>,
        kind: Option<&str>,
        pinned: Option<bool>,
        status: Option<&str>,
        now_ms: i64,
    ) -> Result<Option<AgentMemoryRow>, String> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| format!("failed to start agent memory update transaction: {e}"))?;
        let Some(mut row) = tx
            .query_row(
                "SELECT id, scope, profile_id, kind, fact_key, content, reason, source,
                        pinned, status, hit_count, created_at, updated_at, verified_at
                 FROM agent_memory_entries
                 WHERE id = ?1",
                [id],
                Self::read_agent_memory_row,
            )
            .optional()
            .map_err(|e| format!("failed to load agent memory {id}: {e}"))?
        else {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(None);
        };

        if let Some(new_content) = content {
            row.content = new_content.to_string();
        }
        if let Some(new_scope) = scope {
            row.scope = new_scope.to_string();
        }
        if let Some(new_profile_id) = profile_id {
            row.profile_id = new_profile_id.map(str::to_string);
        }
        if let Some(new_kind) = kind {
            row.kind = new_kind.to_string();
        }
        if let Some(new_pinned) = pinned {
            row.pinned = new_pinned;
        }
        if let Some(new_status) = status {
            row.status = new_status.to_string();
            if new_status == "active" {
                row.verified_at = now_ms;
            }
        }
        if row.scope == "user" {
            row.profile_id = None;
            row.fact_key = None;
        }
        row.updated_at = now_ms;

        tx.execute(
            "UPDATE agent_memory_entries
             SET scope = ?2, profile_id = ?3, kind = ?4, fact_key = ?5, content = ?6,
                 pinned = ?7, status = ?8, updated_at = ?9, verified_at = ?10
             WHERE id = ?1",
            params![
                row.id,
                row.scope,
                row.profile_id,
                row.kind,
                row.fact_key,
                row.content,
                if row.pinned { 1_i64 } else { 0_i64 },
                row.status,
                row.updated_at,
                row.verified_at,
            ],
        )
        .map_err(|e| format!("failed to update agent memory {id}: {e}"))?;
        tx.commit()
            .map_err(|e| format!("failed to commit agent memory update: {e}"))?;
        Ok(Some(row))
    }

    pub(crate) fn delete_agent_memory(&self, id: &str) -> Result<bool, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let removed = conn
            .execute("DELETE FROM agent_memory_entries WHERE id = ?1", [id])
            .map_err(|e| format!("failed to delete agent memory {id}: {e}"))?;
        Ok(removed > 0)
    }

    pub(crate) fn clear_agent_memories(
        &self,
        scope: &str,
        profile_id: Option<&str>,
    ) -> Result<usize, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let removed = if scope == "profile" {
            let Some(pid) = profile_id else {
                return Err("profile_id is required when clearing profile memories".into());
            };
            let _ = conn.execute(
                "DELETE FROM agent_session_digests WHERE profile_id = ?1",
                [pid],
            );
            conn.execute(
                "DELETE FROM agent_memory_entries WHERE scope = 'profile' AND profile_id = ?1",
                [pid],
            )
            .map_err(|e| format!("failed to clear profile memories: {e}"))?
        } else {
            conn.execute("DELETE FROM agent_memory_entries WHERE scope = 'user'", [])
                .map_err(|e| format!("failed to clear user memories: {e}"))?
        };
        Ok(removed)
    }

    // --- Profile Approval Rules ---

    fn read_profile_approval_rule_row(
        row: &rusqlite::Row<'_>,
    ) -> rusqlite::Result<ProfileApprovalRuleRow> {
        Ok(ProfileApprovalRuleRow {
            id: row.get(0)?,
            profile_id: row.get(1)?,
            rule_kind: row.get(2)?,
            rule_key: row.get(3)?,
            executable: row.get(4)?,
            subcommand: row.get(5)?,
            tool_name: row.get(6)?,
            status: row.get(7)?,
            manual_approvals: row.get(8)?,
            auto_hits: row.get(9)?,
            created_at: row.get(10)?,
            updated_at: row.get(11)?,
            last_used_at: row.get(12)?,
        })
    }

    pub(crate) fn is_profile_approval_rule_allowed(
        &self,
        profile_id: &str,
        rule_kind: &str,
        rule_key: &str,
    ) -> Result<bool, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM profile_approval_rules
                 WHERE profile_id = ?1 AND rule_kind = ?2 AND rule_key = ?3 AND status = 'allowed'",
                params![profile_id, rule_kind, rule_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("failed to check profile approval rule: {e}"))?;
        Ok(exists.is_some())
    }

    pub(crate) fn record_profile_approval_auto_hit(
        &self,
        profile_id: &str,
        rule_kind: &str,
        rule_key: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        conn.execute(
            "UPDATE profile_approval_rules
             SET auto_hits = auto_hits + 1, last_used_at = ?4, updated_at = ?4
             WHERE profile_id = ?1 AND rule_kind = ?2 AND rule_key = ?3 AND status = 'allowed'",
            params![profile_id, rule_kind, rule_key, now_ms],
        )
        .map_err(|e| format!("failed to record approval rule auto hit: {e}"))?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn record_profile_manual_approval(
        &self,
        id: &str,
        profile_id: &str,
        rule_kind: &str,
        rule_key: &str,
        executable: Option<&str>,
        subcommand: Option<&str>,
        tool_name: Option<&str>,
        promote_to_allowed: bool,
        now_ms: i64,
    ) -> Result<ProfileApprovalRuleRow, String> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| format!("failed to start approval rule transaction: {e}"))?;
        let target_status = if promote_to_allowed {
            "allowed"
        } else {
            "observed"
        };
        tx.execute(
            "INSERT INTO profile_approval_rules (
                id, profile_id, rule_kind, rule_key, executable, subcommand, tool_name,
                status, manual_approvals, auto_hits, created_at, updated_at, last_used_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, 0, ?9, ?9, ?9)
             ON CONFLICT(profile_id, rule_kind, rule_key) DO UPDATE SET
                manual_approvals = manual_approvals + 1,
                status = CASE
                    WHEN excluded.status = 'allowed' THEN 'allowed'
                    ELSE profile_approval_rules.status
                END,
                updated_at = excluded.updated_at,
                last_used_at = excluded.last_used_at",
            params![
                id,
                profile_id,
                rule_kind,
                rule_key,
                executable,
                subcommand,
                tool_name,
                target_status,
                now_ms,
            ],
        )
        .map_err(|e| format!("failed to upsert profile approval rule: {e}"))?;
        let row = tx
            .query_row(
                "SELECT id, profile_id, rule_kind, rule_key, executable, subcommand, tool_name,
                        status, manual_approvals, auto_hits, created_at, updated_at, last_used_at
                 FROM profile_approval_rules
                 WHERE profile_id = ?1 AND rule_kind = ?2 AND rule_key = ?3",
                params![profile_id, rule_kind, rule_key],
                Self::read_profile_approval_rule_row,
            )
            .map_err(|e| format!("failed to read upserted profile approval rule: {e}"))?;
        tx.commit()
            .map_err(|e| format!("failed to commit approval rule transaction: {e}"))?;
        Ok(row)
    }

    pub(crate) fn get_profile_approval_rule_count(
        &self,
        profile_id: &str,
        rule_kind: &str,
        rule_key: &str,
    ) -> Result<i64, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let count: Option<i64> = conn
            .query_row(
                "SELECT manual_approvals FROM profile_approval_rules
                 WHERE profile_id = ?1 AND rule_kind = ?2 AND rule_key = ?3",
                params![profile_id, rule_kind, rule_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("failed to query profile approval count: {e}"))?;
        Ok(count.unwrap_or(0))
    }

    pub(crate) fn list_profile_approval_rules(
        &self,
        profile_id: &str,
    ) -> Result<Vec<ProfileApprovalRuleRow>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let mut stmt = conn
            .prepare(
                "SELECT id, profile_id, rule_kind, rule_key, executable, subcommand, tool_name,
                        status, manual_approvals, auto_hits, created_at, updated_at, last_used_at
                 FROM profile_approval_rules
                 WHERE profile_id = ?1 AND status = 'allowed'
                 ORDER BY auto_hits DESC, updated_at DESC, rule_key ASC",
            )
            .map_err(|e| format!("failed to prepare profile approval rules query: {e}"))?;
        let rows = stmt
            .query_map([profile_id], Self::read_profile_approval_rule_row)
            .map_err(|e| format!("failed to list profile approval rules: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to read profile approval rule row: {e}"))?;
        Ok(rows)
    }

    pub(crate) fn profile_approval_rule_summary(
        &self,
        profile_id: &str,
    ) -> Result<ProfileApprovalRuleSummary, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let (allowed_count, total_auto_hits): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(auto_hits), 0)
                 FROM profile_approval_rules
                 WHERE profile_id = ?1 AND status = 'allowed'",
                [profile_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| format!("failed to summarize profile approval rules: {e}"))?;
        Ok(ProfileApprovalRuleSummary {
            profile_id: profile_id.to_string(),
            allowed_count: allowed_count.max(0) as usize,
            total_auto_hits,
        })
    }

    pub(crate) fn delete_profile_approval_rule(&self, id: &str) -> Result<bool, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let removed = conn
            .execute("DELETE FROM profile_approval_rules WHERE id = ?1", [id])
            .map_err(|e| format!("failed to delete profile approval rule {id}: {e}"))?;
        Ok(removed > 0)
    }

    pub(crate) fn clear_profile_approval_rules(&self, profile_id: &str) -> Result<usize, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let removed = conn
            .execute(
                "DELETE FROM profile_approval_rules WHERE profile_id = ?1",
                [profile_id],
            )
            .map_err(|e| format!("failed to clear profile approval rules: {e}"))?;
        Ok(removed)
    }

    // --- Agent Session Digests (FTS5 Incident Recall) ---

    fn read_agent_session_digest_row(
        row: &rusqlite::Row<'_>,
    ) -> rusqlite::Result<AgentSessionDigestRow> {
        Ok(AgentSessionDigestRow {
            id: row.get(0)?,
            session_id: row.get(1)?,
            turn_id: row.get(2)?,
            profile_id: row.get(3)?,
            target_kind: row.get(4)?,
            host_label: row.get(5)?,
            session_title: row.get(6)?,
            user_request: row.get(7)?,
            outcome_summary: row.get(8)?,
            commands_summary: row.get(9)?,
            created_at: row.get(10)?,
            updated_at: row.get(11)?,
        })
    }

    pub(crate) fn upsert_agent_session_digest(
        &self,
        row: &AgentSessionDigestRow,
    ) -> Result<(), String> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| format!("failed to start session digest transaction: {e}"))?;
        tx.execute(
            "INSERT INTO agent_session_digests (
                id, session_id, turn_id, profile_id, target_kind, host_label,
                session_title, user_request, outcome_summary, commands_summary,
                created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET
                host_label = excluded.host_label,
                session_title = excluded.session_title,
                user_request = excluded.user_request,
                outcome_summary = excluded.outcome_summary,
                commands_summary = excluded.commands_summary,
                updated_at = excluded.updated_at",
            params![
                row.id,
                row.session_id,
                row.turn_id,
                row.profile_id,
                row.target_kind,
                row.host_label,
                row.session_title,
                row.user_request,
                row.outcome_summary,
                row.commands_summary,
                row.created_at,
                row.updated_at,
            ],
        )
        .map_err(|e| format!("failed to upsert session digest: {e}"))?;

        if let Some(pid) = row.profile_id.as_deref() {
            tx.execute(
                "DELETE FROM agent_session_digests
                 WHERE profile_id = ?1 AND id NOT IN (
                     SELECT id FROM agent_session_digests
                     WHERE profile_id = ?1
                     ORDER BY updated_at DESC, id ASC
                     LIMIT ?2
                 )",
                params![pid, MAX_SESSION_DIGESTS_PER_PROFILE],
            )
            .map_err(|e| format!("failed to prune per-profile session digests: {e}"))?;
        }

        tx.execute(
            "DELETE FROM agent_session_digests
             WHERE id NOT IN (
                 SELECT id FROM agent_session_digests
                 ORDER BY updated_at DESC, id ASC
                 LIMIT ?1
             )",
            params![MAX_SESSION_DIGESTS_GLOBAL],
        )
        .map_err(|e| format!("failed to prune global session digests: {e}"))?;

        tx.commit()
            .map_err(|e| format!("failed to commit session digest: {e}"))
    }

    pub(crate) fn search_agent_session_digests(
        &self,
        query: &str,
        profile_id: Option<&str>,
        exclude_session_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<AgentSessionDigestRow>, String> {
        let clamped_limit = limit.clamp(1, 10) as i64;
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;

        let tokens: Vec<String> = query
            .split(|ch: char| {
                ch.is_whitespace()
                    || matches!(
                        ch,
                        ',' | '.'
                            | ';'
                            | ':'
                            | '!'
                            | '?'
                            | '"'
                            | '\''
                            | '('
                            | ')'
                            | '['
                            | ']'
                            | '{'
                            | '}'
                            | '/'
                            | '\\'
                            | '，'
                            | '。'
                            | '；'
                            | '：'
                            | '！'
                            | '？'
                            | '、'
                    )
            })
            .map(str::trim)
            .filter(|tok| !tok.is_empty())
            .take(8)
            .map(str::to_string)
            .collect();

        let mut results: Vec<AgentSessionDigestRow> = Vec::new();
        let mut seen = std::collections::HashSet::<String>::new();

        // 1. Primary FTS5 BM25 query for fast token & prefix matching.
        if !tokens.is_empty() {
            let fts_query = tokens
                .iter()
                .map(|tok| format!("\"{}\"*", tok.replace('"', "")))
                .collect::<Vec<_>>()
                .join(" OR ");
            let mut stmt = conn
                .prepare(
                    "SELECT d.id, d.session_id, d.turn_id, d.profile_id, d.target_kind,
                            d.host_label, d.session_title, d.user_request, d.outcome_summary,
                            d.commands_summary, d.created_at, d.updated_at
                     FROM agent_session_digests_fts f
                     JOIN agent_session_digests d ON d.rowid = f.rowid
                     WHERE agent_session_digests_fts MATCH ?1
                       AND (?2 IS NULL OR d.profile_id = ?2)
                       AND (?3 IS NULL OR d.session_id != ?3)
                     ORDER BY bm25(agent_session_digests_fts), d.updated_at DESC
                     LIMIT ?4",
                )
                .map_err(|e| format!("failed to prepare FTS5 session digest query: {e}"))?;
            if let Ok(mapped) = stmt.query_map(
                params![fts_query, profile_id, exclude_session_id, clamped_limit],
                Self::read_agent_session_digest_row,
            ) {
                for row in mapped.flatten() {
                    if seen.insert(row.id.clone()) {
                        results.push(row);
                    }
                }
            };
        }

        // 2. Substring LIKE fallback (especially important for CJK short terms).
        if (results.len() as i64) < clamped_limit {
            let like_terms: Vec<String> = if tokens.is_empty() {
                let trimmed = query.trim();
                if trimmed.is_empty() {
                    Vec::new()
                } else {
                    vec![trimmed.to_string()]
                }
            } else {
                tokens
            };
            for term in like_terms {
                if (results.len() as i64) >= clamped_limit {
                    break;
                }
                let escaped = term
                    .replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_");
                let pattern = format!("%{escaped}%");
                let mut stmt = conn
                    .prepare(
                        "SELECT id, session_id, turn_id, profile_id, target_kind, host_label,
                                session_title, user_request, outcome_summary, commands_summary,
                                created_at, updated_at
                         FROM agent_session_digests
                         WHERE (?1 IS NULL OR profile_id = ?1)
                           AND (?2 IS NULL OR session_id != ?2)
                           AND (
                               COALESCE(session_title, '') LIKE ?3 ESCAPE '\\'
                               OR user_request LIKE ?3 ESCAPE '\\'
                               OR outcome_summary LIKE ?3 ESCAPE '\\'
                               OR commands_summary LIKE ?3 ESCAPE '\\'
                           )
                         ORDER BY updated_at DESC, id ASC
                         LIMIT ?4",
                    )
                    .map_err(|e| format!("failed to prepare fallback session digest query: {e}"))?;
                let rows = stmt
                    .query_map(
                        params![profile_id, exclude_session_id, pattern, clamped_limit],
                        Self::read_agent_session_digest_row,
                    )
                    .map_err(|e| format!("failed to run fallback session digest query: {e}"))?;
                for row in rows.flatten() {
                    if (results.len() as i64) >= clamped_limit {
                        break;
                    }
                    if seen.insert(row.id.clone()) {
                        results.push(row);
                    }
                }
            }
        }

        Ok(results)
    }

    pub(crate) fn list_profile_session_digests(
        &self,
        profile_id: &str,
        query: Option<&str>,
        limit: usize,
    ) -> Result<Vec<AgentSessionDigestRow>, String> {
        if let Some(trimmed) = query.map(str::trim).filter(|v| !v.is_empty()) {
            return self.search_agent_session_digests(trimmed, Some(profile_id), None, limit);
        }
        let clamped_limit = limit.clamp(1, 50) as i64;
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let mut stmt = conn
            .prepare(
                "SELECT id, session_id, turn_id, profile_id, target_kind, host_label,
                        session_title, user_request, outcome_summary, commands_summary,
                        created_at, updated_at
                 FROM agent_session_digests
                 WHERE profile_id = ?1
                 ORDER BY updated_at DESC, id ASC
                 LIMIT ?2",
            )
            .map_err(|e| format!("failed to prepare profile session digests list: {e}"))?;
        let rows = stmt
            .query_map(
                params![profile_id, clamped_limit],
                Self::read_agent_session_digest_row,
            )
            .map_err(|e| format!("failed to list profile session digests: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("failed to read profile session digest row: {e}"))?;
        Ok(rows)
    }

    pub(crate) fn delete_agent_session_digest(&self, id: &str) -> Result<bool, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let removed = conn
            .execute("DELETE FROM agent_session_digests WHERE id = ?1", [id])
            .map_err(|e| format!("failed to delete session digest {id}: {e}"))?;
        Ok(removed > 0)
    }

    pub(crate) fn active_memory_counts(
        &self,
        profile_id: Option<&str>,
    ) -> Result<(usize, usize), String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let user_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_memory_entries WHERE scope = 'user' AND status = 'active'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| format!("failed to count active user memories: {e}"))?;
        let host_count: i64 = if let Some(pid) = profile_id.filter(|v| !v.trim().is_empty()) {
            conn.query_row(
                "SELECT COUNT(*) FROM agent_memory_entries WHERE scope = 'profile' AND profile_id = ?1 AND status = 'active'",
                [pid],
                |row| row.get(0),
            )
            .map_err(|e| format!("failed to count active profile memories: {e}"))?
        } else {
            0
        };
        Ok((host_count.max(0) as usize, user_count.max(0) as usize))
    }

    pub(crate) fn compact(&self, db_path: &Path) -> Result<u64, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| format!("database lock poisoned: {e}"))?;
        let before = sqlite_group_bytes(db_path);
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;")
            .map_err(|e| format!("failed to compact main database: {e}"))?;
        let after = sqlite_group_bytes(db_path);
        Ok(before.saturating_sub(after))
    }
}

fn sqlite_group_bytes(db_path: &Path) -> u64 {
    let mut total = 0_u64;
    let base = db_path.as_os_str().to_os_string();
    for suffix in ["", "-wal", "-shm"] {
        let mut candidate = base.clone();
        candidate.push(suffix);
        if let Ok(meta) = std::fs::symlink_metadata(Path::new(&candidate)) {
            if !meta.file_type().is_symlink() && meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

pub(crate) fn current_timestamp_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
pub(crate) mod tests {
    include!("tests/db.rs");
}
