use crate::connection::{connect_sftp, TransferTimeoutGuard};
use crate::db::{Database, SftpRemoteOrphanKind};
use crate::models::{AuthMethod, RemoteConnectionRequest};
use crate::remote_fs::{is_connection_error, remove_remote_orphan_entry, OrphanRemovalOutcome};
use crate::sftp_pool::SftpTransferLimiter;
use log::{debug, warn};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const ORPHAN_SWEEP_COOLDOWN: Duration = Duration::from_secs(5 * 60);
const MAX_ORPHANS_PER_SWEEP: usize = 50;
pub(crate) const MAX_ORPHAN_CLEANUP_ATTEMPTS: i64 = 5;
pub(crate) const MAX_ORPHAN_RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1000;

const ALLOWED_ORPHAN_PREFIXES: &[&str] = &[
    ".shellspan-upload-",
    ".shellspan-upload-backup-",
    ".shellspan-copy-",
    ".shellspan-copy-backup-",
    ".shellspan-tree-",
    ".shellspan-edit-",
];

pub(crate) fn normalize_sftp_orphan_path(remote_path: &str) -> String {
    let mut normalized = String::with_capacity(remote_path.len());
    let mut previous_was_slash = false;
    for ch in remote_path.chars() {
        let ch = if ch == '\\' { '/' } else { ch };
        if ch == '/' {
            if !previous_was_slash {
                normalized.push('/');
                previous_was_slash = true;
            }
        } else {
            normalized.push(ch);
            previous_was_slash = false;
        }
    }
    if normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    normalized
}

pub(crate) fn is_safe_sftp_orphan_path(remote_path: &str) -> bool {
    if remote_path.is_empty() || remote_path.contains('\0') {
        return false;
    }
    let normalized = remote_path.replace('\\', "/");
    let mut basename: Option<&str> = None;
    for segment in normalized.split('/') {
        if segment.is_empty() {
            continue;
        }
        if segment == "." || segment == ".." {
            return false;
        }
        basename = Some(segment);
    }
    let Some(name) = basename else {
        return false;
    };
    ALLOWED_ORPHAN_PREFIXES
        .iter()
        .any(|prefix| name.starts_with(prefix) && name.len() > prefix.len())
}

#[derive(Default, Clone)]
pub(crate) struct SftpOrphanRegistry {
    active_paths: Arc<Mutex<HashSet<(String, String)>>>,
    last_sweep: Arc<Mutex<HashMap<String, Instant>>>,
    in_flight_hosts: Arc<Mutex<HashSet<String>>>,
}

impl SftpOrphanRegistry {
    fn mark_active(&self, host_key: &str, remote_path: &str) {
        let mut active = self
            .active_paths
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active.insert((
            host_key.to_string(),
            normalize_sftp_orphan_path(remote_path),
        ));
    }

    fn unmark_active(&self, host_key: &str, remote_path: &str) {
        let mut active = self
            .active_paths
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active.remove(&(
            host_key.to_string(),
            normalize_sftp_orphan_path(remote_path),
        ));
    }

    pub(crate) fn is_active(&self, host_key: &str, remote_path: &str) -> bool {
        let active = self
            .active_paths
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active.contains(&(
            host_key.to_string(),
            normalize_sftp_orphan_path(remote_path),
        ))
    }

    pub(crate) fn active_paths_for_host(&self, host_key: &str) -> HashSet<String> {
        let active = self
            .active_paths
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active
            .iter()
            .filter(|(entry_host, _)| entry_host == host_key)
            .map(|(_, path)| path.clone())
            .collect()
    }

    fn try_claim_sweep(
        &self,
        host_key: &str,
        now: Instant,
        cooldown: Duration,
    ) -> Option<HostSweepGuard> {
        let mut in_flight = self
            .in_flight_hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if in_flight.contains(host_key) {
            return None;
        }
        {
            let mut last_sweep = self
                .last_sweep
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            last_sweep.retain(|_, previous| now.saturating_duration_since(*previous) < cooldown);
            if let Some(previous) = last_sweep.get(host_key) {
                if now.saturating_duration_since(*previous) < cooldown {
                    return None;
                }
            }
        }
        in_flight.insert(host_key.to_string());
        Some(HostSweepGuard {
            registry: self.clone(),
            host_key: host_key.to_string(),
        })
    }
}

struct HostSweepGuard {
    registry: SftpOrphanRegistry,
    host_key: String,
}

impl Drop for HostSweepGuard {
    fn drop(&mut self) {
        {
            let now = Instant::now();
            let mut last_sweep = self
                .registry
                .last_sweep
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            last_sweep.retain(|_, previous| {
                now.saturating_duration_since(*previous) < ORPHAN_SWEEP_COOLDOWN
            });
            last_sweep.insert(self.host_key.clone(), now);
        }
        let mut in_flight = self
            .registry
            .in_flight_hosts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        in_flight.remove(&self.host_key);
    }
}

#[derive(Clone, Default)]
pub(crate) struct SftpOrphanContext {
    db: Option<Database>,
    registry: Option<SftpOrphanRegistry>,
    host_key: String,
}

impl SftpOrphanContext {
    pub(crate) fn none() -> Self {
        Self::default()
    }

    pub(crate) fn new(
        db: Database,
        registry: SftpOrphanRegistry,
        connection: &RemoteConnectionRequest,
    ) -> Self {
        Self {
            db: Some(db),
            registry: Some(registry),
            host_key: SftpTransferLimiter::host_bucket_key(connection),
        }
    }

    pub(crate) fn track(&self, remote_path: &Path, kind: SftpRemoteOrphanKind) -> SftpOrphanLease {
        let mut lease = self.track_active_only(remote_path);
        lease.persist_as_orphan(kind);
        lease
    }

    /// Hides `remote_path` in active directory listings without writing it to
    /// the persistent orphan cleanup journal. Use for rollback backups that
    /// hold the user's only copy of the previous destination until the swap
    /// succeeds; call [`SftpOrphanLease::persist_as_orphan`] only after the
    /// swap completes if removing the obsolete backup fails.
    pub(crate) fn track_active_only(&self, remote_path: &Path) -> SftpOrphanLease {
        let path_string = normalize_sftp_orphan_path(&remote_path.to_string_lossy());
        if self.host_key.is_empty() || !is_safe_sftp_orphan_path(&path_string) {
            return SftpOrphanLease::noop();
        }
        if let Some(registry) = &self.registry {
            registry.mark_active(&self.host_key, &path_string);
        }
        SftpOrphanLease {
            db: self.db.clone(),
            registry: self.registry.clone(),
            host_key: self.host_key.clone(),
            remote_path: path_string,
            persisted: false,
            resolved: false,
        }
    }
}

pub(crate) struct SftpOrphanLease {
    db: Option<Database>,
    registry: Option<SftpOrphanRegistry>,
    host_key: String,
    remote_path: String,
    persisted: bool,
    resolved: bool,
}

impl SftpOrphanLease {
    fn noop() -> Self {
        Self {
            db: None,
            registry: None,
            host_key: String::new(),
            remote_path: String::new(),
            persisted: false,
            resolved: true,
        }
    }

    /// Records this tracked path in the persistent orphan journal so a future
    /// reconnect sweep can remove it if immediate cleanup fails.
    pub(crate) fn persist_as_orphan(&mut self, kind: SftpRemoteOrphanKind) {
        if self.resolved
            || self.persisted
            || self.host_key.is_empty()
            || self.remote_path.is_empty()
        {
            return;
        }
        if let Some(db) = &self.db {
            if let Err(error) =
                db.record_sftp_remote_orphan(&self.host_key, &self.remote_path, kind)
            {
                warn!(
                    "Failed to record SFTP remote orphan {}: {error}",
                    self.remote_path
                );
            } else {
                self.persisted = true;
            }
        }
    }

    /// Marks the tracked remote path as either promoted to its final destination
    /// or confirmed deleted from the server, removing it from the orphan journal.
    pub(crate) fn mark_resolved(mut self) {
        self.resolved = true;
        if self.persisted {
            if let Some(db) = &self.db {
                if let Err(error) = db.remove_sftp_remote_orphan(&self.host_key, &self.remote_path)
                {
                    warn!(
                        "Failed to remove resolved SFTP orphan {}: {error}",
                        self.remote_path
                    );
                }
            }
        }
    }
}

impl Drop for SftpOrphanLease {
    fn drop(&mut self) {
        if let Some(registry) = &self.registry {
            if !self.host_key.is_empty() && !self.remote_path.is_empty() {
                registry.unmark_active(&self.host_key, &self.remote_path);
            }
        }
    }
}

pub(crate) fn supports_background_orphan_reconnect(connection: &RemoteConnectionRequest) -> bool {
    if connection.auth_method == AuthMethod::KeyboardInteractive {
        return false;
    }
    if connection
        .jump_host
        .as_ref()
        .is_some_and(|jump| jump.auth_method == AuthMethod::KeyboardInteractive)
    {
        return false;
    }
    true
}

pub(crate) fn schedule_orphan_cleanup(
    db: Database,
    registry: SftpOrphanRegistry,
    transfer_limiter: SftpTransferLimiter,
    connection: RemoteConnectionRequest,
    known_hosts: Option<PathBuf>,
) {
    if !supports_background_orphan_reconnect(&connection) {
        return;
    }
    let host_key = SftpTransferLimiter::host_bucket_key(&connection);
    match db.has_sftp_remote_orphans(&host_key) {
        Ok(true) => {}
        Ok(false) => return,
        Err(error) => {
            warn!("Failed to inspect SFTP orphan journal for {host_key}: {error}");
            return;
        }
    }
    let Some(sweep_guard) =
        registry.try_claim_sweep(&host_key, Instant::now(), ORPHAN_SWEEP_COOLDOWN)
    else {
        return;
    };

    tauri::async_runtime::spawn(async move {
        let _sweep_guard = sweep_guard;
        let Ok(permit) = transfer_limiter
            .acquire(&host_key, None, "orphan cleanup cancelled")
            .await
        else {
            return;
        };
        let sweep_result = tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            run_orphan_sweep_blocking(
                &db,
                &registry,
                &host_key,
                &connection,
                known_hosts.as_deref(),
            );
        })
        .await;
        if let Err(error) = sweep_result {
            warn!("SFTP orphan cleanup task panicked: {error}");
        }
    });
}

fn run_orphan_sweep_blocking(
    db: &Database,
    registry: &SftpOrphanRegistry,
    host_key: &str,
    connection: &RemoteConnectionRequest,
    known_hosts: Option<&Path>,
) {
    let rows = match db.list_sftp_remote_orphans(host_key, MAX_ORPHANS_PER_SWEEP) {
        Ok(rows) if !rows.is_empty() => rows,
        Ok(_) => return,
        Err(error) => {
            warn!("Failed to load SFTP remote orphans for {host_key}: {error}");
            return;
        }
    };

    let mut candidates = Vec::new();
    for row in rows {
        if !is_safe_sftp_orphan_path(&row.remote_path) {
            warn!(
                "Dropping unsafe SFTP orphan journal entry host={host_key} path={}",
                row.remote_path
            );
            let _ = db.remove_sftp_remote_orphan(host_key, &row.remote_path);
            continue;
        }
        if registry.is_active(host_key, &row.remote_path) {
            continue;
        }
        candidates.push(row);
    }
    if candidates.is_empty() {
        return;
    }

    let connected = match connect_sftp(connection, None, known_hosts) {
        Ok(connected) => connected,
        Err(error) => {
            debug!("Skipping SFTP orphan cleanup for {host_key}; failed to connect: {error:?}");
            return;
        }
    };
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _transfer_timeout = TransferTimeoutGuard::new(&connected.session);

    for row in candidates {
        if registry.is_active(host_key, &row.remote_path) {
            continue;
        }
        match remove_remote_orphan_entry(&connected.sftp, Path::new(&row.remote_path)) {
            Ok(OrphanRemovalOutcome::Removed | OrphanRemovalOutcome::AlreadyMissing) => {
                if let Err(error) = db.remove_sftp_remote_orphan(host_key, &row.remote_path) {
                    warn!(
                        "Cleaned SFTP orphan {} but failed to update journal: {error}",
                        row.remote_path
                    );
                }
            }
            Err(error) => {
                if is_connection_error(&error) {
                    warn!(
                        "Aborting SFTP orphan sweep for {host_key} after connection error: {error:?}"
                    );
                    break;
                }
                warn!(
                    "Failed to remove SFTP orphan {} (attempt {}): {error:?}",
                    row.remote_path,
                    row.attempt_count + 1
                );
                let _ = db.mark_sftp_remote_orphan_attempt(
                    host_key,
                    &row.remote_path,
                    MAX_ORPHAN_CLEANUP_ATTEMPTS,
                    MAX_ORPHAN_RETENTION_MS,
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::tests::test_db;

    #[test]
    fn orphan_path_guard_accepts_only_shellspan_sftp_temp_names() {
        assert!(is_safe_sftp_orphan_path("/var/data/.shellspan-upload-1234"));
        assert!(is_safe_sftp_orphan_path(
            "/var/data/.shellspan-upload-backup-1234"
        ));
        assert!(is_safe_sftp_orphan_path("/var/data/.shellspan-copy-abcd"));
        assert!(is_safe_sftp_orphan_path(
            "/var/data/.shellspan-copy-backup-abcd"
        ));
        assert!(is_safe_sftp_orphan_path("/var/data/.shellspan-tree-efgh"));

        assert!(!is_safe_sftp_orphan_path(""));
        assert!(!is_safe_sftp_orphan_path("/var/data/report.txt"));
        assert!(!is_safe_sftp_orphan_path("/var/data/.shellspan-upload-"));
        assert!(!is_safe_sftp_orphan_path("/var/data/.shellspan-vim-1234"));
        assert!(!is_safe_sftp_orphan_path(
            "/var/data/../.shellspan-upload-1234"
        ));
        assert!(!is_safe_sftp_orphan_path(
            "/var/data/.shellspan-upload-1234/payload"
        ));
        assert!(!is_safe_sftp_orphan_path(
            "/var/data/.shellspan-upload-1234\0"
        ));
    }

    #[test]
    fn orphan_lease_tracks_active_paths_and_retains_unresolved_entries() {
        let db = test_db();
        let registry = SftpOrphanRegistry::default();
        let context = SftpOrphanContext {
            db: Some(db.clone()),
            registry: Some(registry.clone()),
            host_key: "example.com:22:alice".to_string(),
        };

        let unresolved_path = Path::new("/tmp/.shellspan-upload-unresolved");
        {
            let _lease = context.track(unresolved_path, SftpRemoteOrphanKind::File);
            assert!(registry.is_active("example.com:22:alice", "/tmp/.shellspan-upload-unresolved"));
            assert!(db.has_sftp_remote_orphans("example.com:22:alice").unwrap());
        }
        assert!(!registry.is_active("example.com:22:alice", "/tmp/.shellspan-upload-unresolved"));
        assert_eq!(
            db.list_sftp_remote_orphans("example.com:22:alice", 10)
                .unwrap()
                .len(),
            1
        );

        let resolved_path = Path::new("/tmp/.shellspan-copy-resolved");
        {
            let lease = context.track(resolved_path, SftpRemoteOrphanKind::File);
            assert!(registry.is_active("example.com:22:alice", "/tmp/.shellspan-copy-resolved"));
            lease.mark_resolved();
        }
        assert!(!registry.is_active("example.com:22:alice", "/tmp/.shellspan-copy-resolved"));
        let rows = db
            .list_sftp_remote_orphans("example.com:22:alice", 10)
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].remote_path, "/tmp/.shellspan-upload-unresolved");
    }

    #[test]
    fn sweep_claim_enforces_in_flight_exclusivity_and_cooldown() {
        let registry = SftpOrphanRegistry::default();
        let now = Instant::now();
        let cooldown = Duration::from_secs(60);

        let guard = registry
            .try_claim_sweep("host-a", now, cooldown)
            .expect("first claim should succeed");
        assert!(registry.try_claim_sweep("host-a", now, cooldown).is_none());
        drop(guard);

        // Immediately after drop, cooldown blocks another sweep for the same host.
        assert!(registry
            .try_claim_sweep("host-a", Instant::now(), cooldown)
            .is_none());
        // A different host can still be claimed immediately.
        assert!(registry
            .try_claim_sweep("host-b", Instant::now(), cooldown)
            .is_some());
        // After cooldown elapses, the original host can be claimed again.
        assert!(registry
            .try_claim_sweep(
                "host-a",
                Instant::now() + cooldown + Duration::from_secs(1),
                cooldown
            )
            .is_some());
    }

    #[test]
    fn background_orphan_reconnect_skips_keyboard_interactive_routes() {
        use crate::models::JumpHostConfig;

        let base = RemoteConnectionRequest {
            host: "example.com".to_string(),
            port: 22,
            username: "alice".to_string(),
            auth_method: AuthMethod::Password,
            password: None,
            private_key_data: None,
            keychain_key_id: None,
            passphrase: None,
            identity_files: None,
            jump_host: None,
            transport_mode: crate::models::SshTransportMode::Builtin,
            openssh_alias: None,
            remote_helper_mode: crate::models::RemoteHelperMode::Off,
        };
        assert!(supports_background_orphan_reconnect(&base));

        let interactive_primary = RemoteConnectionRequest {
            auth_method: AuthMethod::KeyboardInteractive,
            ..base.clone()
        };
        assert!(!supports_background_orphan_reconnect(&interactive_primary));

        let interactive_jump = RemoteConnectionRequest {
            jump_host: Some(JumpHostConfig {
                host: "bastion.example.com".to_string(),
                port: 22,
                username: "jump".to_string(),
                auth_method: AuthMethod::KeyboardInteractive,
                password: None,
                private_key_data: None,
                keychain_key_id: None,
                passphrase: None,
            }),
            ..base
        };
        assert!(!supports_background_orphan_reconnect(&interactive_jump));
    }

    #[test]
    fn normalize_sftp_orphan_path_collapses_slashes_and_strips_trailing_slash() {
        assert_eq!(normalize_sftp_orphan_path(""), "");
        assert_eq!(normalize_sftp_orphan_path("/"), "/");
        assert_eq!(normalize_sftp_orphan_path("///"), "/");
        assert_eq!(
            normalize_sftp_orphan_path("/xh22sc//H86/.shellspan-tree-1/"),
            "/xh22sc/H86/.shellspan-tree-1"
        );
        assert_eq!(
            normalize_sftp_orphan_path(r"\xh22sc\H86\.shellspan-copy-backup-2\"),
            "/xh22sc/H86/.shellspan-copy-backup-2"
        );
    }

    #[test]
    fn active_paths_for_host_returns_only_current_host_active_entries() {
        let registry = SftpOrphanRegistry::default();
        let host_a = SftpOrphanContext {
            db: None,
            registry: Some(registry.clone()),
            host_key: "host-a:22:alice".to_string(),
        };
        let host_b = SftpOrphanContext {
            db: None,
            registry: Some(registry.clone()),
            host_key: "host-b:22:alice".to_string(),
        };

        let lease_a = host_a.track(
            Path::new("/srv//app/.shellspan-tree-1/"),
            SftpRemoteOrphanKind::Tree,
        );
        let _lease_b = host_b.track(
            Path::new("/srv/app/.shellspan-copy-backup-2"),
            SftpRemoteOrphanKind::Backup,
        );

        let active_a = registry.active_paths_for_host("host-a:22:alice");
        assert_eq!(
            active_a,
            HashSet::from(["/srv/app/.shellspan-tree-1".to_string()])
        );
        assert!(registry.is_active("host-a:22:alice", "/srv/app/.shellspan-tree-1"));

        drop(lease_a);
        assert!(registry.active_paths_for_host("host-a:22:alice").is_empty());
        assert_eq!(
            registry.active_paths_for_host("host-b:22:alice"),
            HashSet::from(["/srv/app/.shellspan-copy-backup-2".to_string()])
        );
    }

    #[test]
    fn track_active_only_does_not_persist_backup_until_swap_succeeds() {
        let db = test_db();
        let registry = SftpOrphanRegistry::default();
        let ctx = SftpOrphanContext {
            db: Some(db.clone()),
            registry: Some(registry.clone()),
            host_key: "host-a:22:alice".to_string(),
        };
        let backup = Path::new("/srv/app/.shellspan-upload-backup-1234");

        // Active-only lease hides backup in listings without writing to DB.
        let lease = ctx.track_active_only(backup);
        assert!(registry.is_active("host-a:22:alice", "/srv/app/.shellspan-upload-backup-1234"));
        assert!(db
            .list_sftp_remote_orphans("host-a:22:alice", 3)
            .unwrap()
            .is_empty());

        // Dropping without persisting (e.g. crash/disconnect mid-swap) leaves
        // no DB orphan record, so reconnect sweep will never delete user's sole backup.
        drop(lease);
        assert!(!registry.is_active("host-a:22:alice", "/srv/app/.shellspan-upload-backup-1234"));
        assert!(db
            .list_sftp_remote_orphans("host-a:22:alice", 3)
            .unwrap()
            .is_empty());

        // Persisting explicitly (only after swap succeeds and cleanup fails) records it.
        let mut lease2 = ctx.track_active_only(backup);
        lease2.persist_as_orphan(SftpRemoteOrphanKind::Backup);
        drop(lease2);
        let persisted = db.list_sftp_remote_orphans("host-a:22:alice", 3).unwrap();
        assert_eq!(persisted.len(), 1);
        assert_eq!(
            persisted[0].remote_path,
            "/srv/app/.shellspan-upload-backup-1234"
        );
    }
}
