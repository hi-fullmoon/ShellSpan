use crate::models::{
    AuthMethod, ConnectedSftp, ConnectionError, JumpHostConfig, RemoteConnectionRequest,
};
use log::{debug, info, warn};
use sha2::{Digest, Sha256};
use std::collections::hash_map::{Entry, HashMap};
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Condvar, Mutex, MutexGuard,
};
use std::time::{Duration, Instant};

const SFTP_POOL_IDLE_TTL: Duration = Duration::from_secs(300);
const SFTP_POOL_REAPER_INTERVAL: Duration = Duration::from_secs(60);
const SFTP_POOL_HEALTH_CHECK_IDLE: Duration = Duration::from_secs(30);
const MAX_SFTP_POOL_ENTRIES: usize = 32;
const INTERACTIVE_POOL_IDLE_TTL: Duration = Duration::from_secs(60);
const MAX_INTERACTIVE_POOL_PER_KEY: usize = 2;
const MAX_INTERACTIVE_POOL_TOTAL: usize = 16;
pub(crate) const SFTP_POOL_GET_ABORTED_MESSAGE: &str = "sftp pool lookup aborted";
const SFTP_CONNECT_WAIT_POLL_INTERVAL: Duration = Duration::from_millis(50);
/// Backstop for followers waiting on a leader's handshake; aligned with
/// `interactive_auth::CONNECTION_TIMEOUT` (120s) so 2FA prompts do not cause
/// followers to release the in-flight slot prematurely.
const SFTP_CONNECT_WAIT_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_CONCURRENT_SFTP_TRANSFERS: usize = 8;
const MAX_CONCURRENT_SFTP_TRANSFERS_PER_HOST: usize = 3;
const MAX_CONCURRENT_SFTP_INTERACTIVE_OPS: usize = 4;
const MAX_CONCURRENT_SFTP_INTERACTIVE_OPS_PER_HOST: usize = 2;
const SFTP_TRANSFER_LIMITER_POLL_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Clone)]
struct TransferConcurrencyLane {
    global: Arc<tokio::sync::Semaphore>,
    per_host: Arc<Mutex<HashMap<String, Arc<tokio::sync::Semaphore>>>>,
    per_host_limit: usize,
}

impl TransferConcurrencyLane {
    fn new(global_limit: usize, per_host_limit: usize) -> Self {
        Self {
            global: Arc::new(tokio::sync::Semaphore::new(global_limit)),
            per_host: Arc::new(Mutex::new(HashMap::new())),
            per_host_limit,
        }
    }

    fn host_semaphore(&self, host_key: &str) -> Arc<tokio::sync::Semaphore> {
        let mut per_host = self
            .per_host
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        per_host.retain(|key, sem| {
            key == host_key
                || Arc::strong_count(sem) > 1
                || sem.available_permits() < self.per_host_limit
        });
        per_host
            .entry(host_key.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(self.per_host_limit)))
            .clone()
    }

    async fn acquire(
        &self,
        host_key: &str,
        cancel_flag: Option<&AtomicBool>,
        cancel_message: &str,
    ) -> Result<SftpTransferPermit, String> {
        let host_semaphore = self.host_semaphore(host_key);

        // Acquire the per-host permit before the global permit so queued work
        // for one saturated host can never consume global permits and starve
        // transfers to other hosts.
        let host_permit =
            acquire_semaphore_cancellable(host_semaphore, cancel_flag, cancel_message).await?;
        let global_permit =
            acquire_semaphore_cancellable(self.global.clone(), cancel_flag, cancel_message).await?;
        Ok(SftpTransferPermit {
            _host_permit: host_permit,
            _secondary_host_permit: None,
            _global_permit: global_permit,
        })
    }

    async fn acquire_pair(
        &self,
        first_host_key: &str,
        second_host_key: &str,
        cancel_flag: Option<&AtomicBool>,
        cancel_message: &str,
    ) -> Result<SftpTransferPermit, String> {
        if first_host_key == second_host_key {
            return self
                .acquire(first_host_key, cancel_flag, cancel_message)
                .await;
        }
        // Always lock distinct host buckets in lexicographical order to prevent
        // ABBA deadlocks between opposing cross-host transfers.
        let (ordered_first, ordered_second) = if first_host_key < second_host_key {
            (first_host_key, second_host_key)
        } else {
            (second_host_key, first_host_key)
        };
        let first_semaphore = self.host_semaphore(ordered_first);
        let second_semaphore = self.host_semaphore(ordered_second);
        let first_permit =
            acquire_semaphore_cancellable(first_semaphore, cancel_flag, cancel_message).await?;
        let second_permit =
            acquire_semaphore_cancellable(second_semaphore, cancel_flag, cancel_message).await?;
        let global_permit =
            acquire_semaphore_cancellable(self.global.clone(), cancel_flag, cancel_message).await?;
        Ok(SftpTransferPermit {
            _host_permit: first_permit,
            _secondary_host_permit: Some(second_permit),
            _global_permit: global_permit,
        })
    }
}

/// Bounds concurrent dedicated-connection SFTP operations globally and per
/// host so bursts of uploads/downloads/previews do not overwhelm remote
/// `sshd MaxStartups` or local blocking worker pools. Bulk transfers and
/// interactive preview/open reads use separate lanes so background uploads
/// or downloads never stall interactive previews on the same host.
#[derive(Clone)]
pub(crate) struct SftpTransferLimiter {
    bulk: TransferConcurrencyLane,
    interactive: TransferConcurrencyLane,
}

impl Default for SftpTransferLimiter {
    fn default() -> Self {
        Self {
            bulk: TransferConcurrencyLane::new(
                MAX_CONCURRENT_SFTP_TRANSFERS,
                MAX_CONCURRENT_SFTP_TRANSFERS_PER_HOST,
            ),
            interactive: TransferConcurrencyLane::new(
                MAX_CONCURRENT_SFTP_INTERACTIVE_OPS,
                MAX_CONCURRENT_SFTP_INTERACTIVE_OPS_PER_HOST,
            ),
        }
    }
}

pub(crate) struct SftpTransferPermit {
    _host_permit: tokio::sync::OwnedSemaphorePermit,
    _secondary_host_permit: Option<tokio::sync::OwnedSemaphorePermit>,
    _global_permit: tokio::sync::OwnedSemaphorePermit,
}

impl SftpTransferLimiter {
    pub(crate) fn host_bucket_key(request: &RemoteConnectionRequest) -> String {
        let mut key = format!("{}:{}:{}", request.host, request.port, request.username);
        if let Some(jump) = &request.jump_host {
            key.push_str(&format!(
                "|jump={}:{}:{}",
                jump.host, jump.port, jump.username
            ));
        }
        key
    }

    pub(crate) async fn acquire(
        &self,
        host_key: &str,
        cancel_flag: Option<&AtomicBool>,
        cancel_message: &str,
    ) -> Result<SftpTransferPermit, String> {
        self.bulk
            .acquire(host_key, cancel_flag, cancel_message)
            .await
    }

    pub(crate) async fn acquire_pair(
        &self,
        first_host_key: &str,
        second_host_key: &str,
        cancel_flag: Option<&AtomicBool>,
        cancel_message: &str,
    ) -> Result<SftpTransferPermit, String> {
        self.bulk
            .acquire_pair(first_host_key, second_host_key, cancel_flag, cancel_message)
            .await
    }

    pub(crate) async fn acquire_interactive(
        &self,
        host_key: &str,
        cancel_flag: Option<&AtomicBool>,
        cancel_message: &str,
    ) -> Result<SftpTransferPermit, String> {
        self.interactive
            .acquire(host_key, cancel_flag, cancel_message)
            .await
    }
}

async fn acquire_semaphore_cancellable(
    semaphore: Arc<tokio::sync::Semaphore>,
    cancel_flag: Option<&AtomicBool>,
    cancel_message: &str,
) -> Result<tokio::sync::OwnedSemaphorePermit, String> {
    loop {
        if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(cancel_message.to_string());
        }
        match tokio::time::timeout(
            SFTP_TRANSFER_LIMITER_POLL_INTERVAL,
            semaphore.clone().acquire_owned(),
        )
        .await
        {
            Ok(Ok(permit)) => {
                if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                    return Err(cancel_message.to_string());
                }
                return Ok(permit);
            }
            Ok(Err(_)) => return Err("sftp transfer limiter closed".to_string()),
            Err(_) => continue,
        }
    }
}

#[derive(Debug, Eq, PartialEq, Hash, Clone)]
pub(crate) struct ConnectionKey {
    host: String,
    port: u16,
    username: String,
    auth_method: AuthMethod,
    password_hash: String,
    private_key_data_hash: String,
    passphrase_hash: String,
    identity_files: Option<Vec<String>>,
    jump_host: Option<JumpHostKey>,
}

#[derive(Debug, Eq, PartialEq, Hash, Clone)]
pub(crate) struct JumpHostKey {
    host: String,
    port: u16,
    username: String,
    auth_method: AuthMethod,
    password_hash: String,
    private_key_data_hash: String,
    passphrase_hash: String,
}

#[derive(Default, Clone)]
pub(crate) struct SftpPool {
    activity_owners: Arc<Mutex<HashMap<ConnectionKey, std::sync::Weak<uuid::Uuid>>>>,
    sessions: Arc<Mutex<HashMap<ConnectionKey, PooledEntry>>>,
    /// Separate short-TTL checkout/checkin pool of dedicated SFTP sessions for
    /// interactive reads/writes (preview, edit, open, owner lookup). Entries
    /// are popped out exclusively during an operation so they never contend
    /// with the shared browsing pool mutex while still eliminating repeated
    /// SSH handshakes across rapid previews/saves.
    interactive: Arc<Mutex<HashMap<ConnectionKey, Vec<PooledEntry>>>>,
    in_flight: Arc<Mutex<HashMap<ConnectionKey, Arc<ConnectSlot>>>>,
}

struct PooledEntry {
    connection: Arc<Mutex<ConnectedSftp>>,
    last_used: Instant,
    last_verified: Instant,
}

impl PooledEntry {
    /// Gracefully close the SSH session before the entry is dropped; failures
    /// are ignored because the connection is being discarded anyway.
    fn disconnect(self) {
        let connected = self
            .connection
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = connected.session.disconnect(None, "", None);
    }
}

fn disconnect_entries(entries: Vec<PooledEntry>) {
    for entry in entries {
        entry.disconnect();
    }
}

fn disconnect_entries_in_background(entries: Vec<PooledEntry>) {
    if entries.is_empty() {
        return;
    }
    // Reuse Tokio's bounded blocking pool when running inside the app runtime
    // instead of spawning an unbounded number of standalone OS threads.
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn_blocking(move || disconnect_entries(entries));
        return;
    }
    if let Err(error) = std::thread::Builder::new()
        .name("sftp-pool-evict".to_string())
        .spawn(move || disconnect_entries(entries))
    {
        warn!("Failed to spawn SFTP pool eviction thread: {error}");
    }
}

/// Outcome of claiming the right to establish a pooled connection: exactly one
/// caller becomes the leader and handshakes; concurrent callers become
/// followers waiting on the shared slot instead of handshaking themselves.
#[allow(clippy::large_enum_variant)]
pub(crate) enum ConnectClaim {
    Leader(ConnectLeaderGuard),
    Follower(Arc<ConnectSlot>),
}

/// Leader-side RAII guard. If the leader panics (or otherwise exits early)
/// between `begin_connect` and `finish_connect`, dropping the guard resolves
/// the slot as failed so followers never wait on it forever. After a normal
/// `finish_connect` the slot is already gone from `in_flight`, so the drop is
/// a no-op.
pub(crate) struct ConnectLeaderGuard {
    in_flight: Arc<Mutex<HashMap<ConnectionKey, Arc<ConnectSlot>>>>,
    key: ConnectionKey,
    slot: Arc<ConnectSlot>,
}

impl Drop for ConnectLeaderGuard {
    fn drop(&mut self) {
        let mut in_flight = self
            .in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut state = self
            .slot
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let notify = if matches!(*state, ConnectState::Pending) {
            warn!(
                "SFTP connect leader for {} dropped before finishing; failing slot",
                self.key.label()
            );
            *state = ConnectState::Failed(ConnectionError::Other {
                message: "connection attempt aborted".to_string(),
            });
            true
        } else {
            false
        };

        // Publish this generation's failure before making the key vacant. This
        // prevents begin_connect from installing a replacement in the gap while
        // existing followers can still observe Pending.
        if in_flight
            .get(&self.key)
            .is_some_and(|current| Arc::ptr_eq(current, &self.slot))
        {
            in_flight.remove(&self.key);
        }
        drop(in_flight);
        drop(state);
        if notify {
            self.slot.ready.notify_all();
        }
    }
}

pub(crate) struct ConnectSlot {
    state: Mutex<ConnectState>,
    ready: Condvar,
}

enum ConnectState {
    Pending,
    Ready(Arc<Mutex<ConnectedSftp>>),
    Failed(ConnectionError),
}

impl ConnectSlot {
    fn new() -> Self {
        Self {
            state: Mutex::new(ConnectState::Pending),
            ready: Condvar::new(),
        }
    }
}

impl SftpPool {
    // Use the pool's authoritative connection equality, never a UI tab or a
    // newly invented host/credential digest. Only a random opaque handle leaves
    // this registry; stale entries are released with their last activity.
    pub(crate) fn activity_owner(
        &self,
        request: &RemoteConnectionRequest,
    ) -> crate::petdex::types::ActivityOwner {
        let mut owners = self
            .activity_owners
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        owners.retain(|_, owner| owner.strong_count() > 0);
        let key = connection_key(request);
        let owner = owners
            .get(&key)
            .and_then(std::sync::Weak::upgrade)
            .unwrap_or_else(|| {
                let id = Arc::new(uuid::Uuid::new_v4());
                owners.insert(key, Arc::downgrade(&id));
                id
            });
        crate::petdex::types::ActivityOwner::Connection(owner)
    }
    /// Periodically reaps idle pooled sessions so unused remote `sshd` /
    /// `sftp-server` processes and local sockets are released even when the
    /// user stops interacting with the SFTP view.
    pub(crate) fn spawn_reaper(&self) {
        let pool = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(SFTP_POOL_REAPER_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            interval.tick().await;
            loop {
                interval.tick().await;
                let evicted = pool.evict_expired();
                if evicted > 0 {
                    debug!("SFTP pool background reaper evicted {evicted} idle session(s)");
                }
            }
        });
    }

    pub(crate) fn evict_expired(&self) -> usize {
        self.evict_expired_with_ttl(SFTP_POOL_IDLE_TTL)
            + self.evict_expired_interactive_with_ttl(INTERACTIVE_POOL_IDLE_TTL)
    }

    pub(crate) fn evict_expired_with_ttl(&self, ttl: Duration) -> usize {
        let mut evicted = Vec::new();
        {
            let mut sessions = self.lock_sessions();
            let expired_keys: Vec<ConnectionKey> = sessions
                .iter()
                .filter(|(_, entry)| entry.last_used.elapsed() > ttl)
                .map(|(key, _)| key.clone())
                .collect();
            for expired_key in expired_keys {
                if let Some(entry) = sessions.remove(&expired_key) {
                    debug!(
                        "SFTP pool entry reaped after idle TTL {}",
                        expired_key.label()
                    );
                    evicted.push(entry);
                }
            }
        }
        {
            let mut owners = self
                .activity_owners
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            owners.retain(|_, owner| owner.strong_count() > 0);
        }
        let count = evicted.len();
        disconnect_entries_in_background(evicted);
        count
    }

    pub(crate) fn evict_expired_interactive_with_ttl(&self, ttl: Duration) -> usize {
        let mut evicted = Vec::new();
        {
            let mut interactive = self.lock_interactive();
            Self::drain_expired_interactive(&mut interactive, ttl, &mut evicted);
        }
        let count = evicted.len();
        disconnect_entries_in_background(evicted);
        count
    }

    /// Exclusively borrows an idle dedicated SFTP connection for short-lived
    /// interactive work (preview, edit read/write, external open, owner exec).
    /// Returns `Ok(None)` when no healthy idle connection is available.
    pub(crate) fn checkout_interactive(
        &self,
        request: &RemoteConnectionRequest,
        abort_flag: Option<&AtomicBool>,
    ) -> Result<Option<Arc<Mutex<ConnectedSftp>>>, ConnectionError> {
        ensure_pool_lookup_not_aborted(abort_flag)?;
        let key = connection_key(request);
        let mut evicted = Vec::new();
        loop {
            ensure_pool_lookup_not_aborted(abort_flag)?;
            let candidate = {
                let mut interactive = self.lock_interactive();
                Self::drain_expired_interactive(
                    &mut interactive,
                    INTERACTIVE_POOL_IDLE_TTL,
                    &mut evicted,
                );
                let popped = interactive.get_mut(&key).and_then(Vec::pop);
                if interactive.get(&key).is_some_and(Vec::is_empty) {
                    interactive.remove(&key);
                }
                popped
            };
            if !evicted.is_empty() {
                disconnect_entries_in_background(std::mem::take(&mut evicted));
            }
            let Some(entry) = candidate else {
                return Ok(None);
            };
            if should_health_check(entry.last_verified.elapsed()) {
                match connection_is_healthy(&entry.connection, abort_flag) {
                    Ok(true) => return Ok(Some(entry.connection)),
                    Ok(false) => {
                        debug!(
                            "Interactive SFTP pool entry failed health check {}",
                            key.label()
                        );
                        disconnect_entries_in_background(vec![entry]);
                        continue;
                    }
                    Err(error) => {
                        // Caller aborted while probing: return the entry if we
                        // did not prove it dead, or disconnect it cleanly.
                        disconnect_entries_in_background(vec![entry]);
                        return Err(error);
                    }
                }
            }
            return Ok(Some(entry.connection));
        }
    }

    /// Returns a healthy dedicated SFTP connection to the short-lived
    /// interactive pool after an operation succeeds without cancellation or
    /// transport error.
    pub(crate) fn checkin_interactive(
        &self,
        request: &RemoteConnectionRequest,
        connection: Arc<Mutex<ConnectedSftp>>,
    ) {
        let key = connection_key(request);
        let now = Instant::now();
        let entry = PooledEntry {
            connection,
            last_used: now,
            last_verified: now,
        };
        let mut evicted = Vec::new();
        {
            let mut interactive = self.lock_interactive();
            Self::drain_expired_interactive(
                &mut interactive,
                INTERACTIVE_POOL_IDLE_TTL,
                &mut evicted,
            );
            let bucket = interactive.entry(key.clone()).or_default();
            while bucket.len() >= MAX_INTERACTIVE_POOL_PER_KEY {
                evicted.push(bucket.remove(0));
            }
            bucket.push(entry);

            let mut total: usize = interactive.values().map(Vec::len).sum();
            while total > MAX_INTERACTIVE_POOL_TOTAL {
                let oldest_key = interactive
                    .iter()
                    .filter_map(|(k, entries)| {
                        entries.first().map(|oldest| (k.clone(), oldest.last_used))
                    })
                    .min_by_key(|(_, last_used)| *last_used)
                    .map(|(k, _)| k);
                let Some(evict_key) = oldest_key else {
                    break;
                };
                if let Some(entries) = interactive.get_mut(&evict_key) {
                    if !entries.is_empty() {
                        evicted.push(entries.remove(0));
                        total = total.saturating_sub(1);
                    }
                    if entries.is_empty() {
                        interactive.remove(&evict_key);
                    }
                }
            }
        }
        disconnect_entries_in_background(evicted);
    }

    fn drain_expired_interactive(
        interactive: &mut HashMap<ConnectionKey, Vec<PooledEntry>>,
        ttl: Duration,
        evicted: &mut Vec<PooledEntry>,
    ) {
        interactive.retain(|_, entries| {
            let mut kept = Vec::with_capacity(entries.len());
            for entry in entries.drain(..) {
                if entry.last_used.elapsed() > ttl {
                    evicted.push(entry);
                } else {
                    kept.push(entry);
                }
            }
            *entries = kept;
            !entries.is_empty()
        });
    }

    pub(crate) fn get(
        &self,
        request: &RemoteConnectionRequest,
    ) -> Option<Arc<Mutex<ConnectedSftp>>> {
        match self.get_with_abort(request, None) {
            Ok(connection) => connection,
            Err(_) => unreachable!("a pool lookup without an abort flag cannot be aborted"),
        }
    }

    pub(crate) fn get_with_abort(
        &self,
        request: &RemoteConnectionRequest,
        abort_flag: Option<&AtomicBool>,
    ) -> Result<Option<Arc<Mutex<ConnectedSftp>>>, ConnectionError> {
        ensure_pool_lookup_not_aborted(abort_flag)?;
        let key = connection_key(request);
        let mut evicted = Vec::new();
        let found = {
            let mut sessions = self.lock_sessions();
            // Opportunistic full-table sweep: evict every entry past the idle
            // TTL so stale connections do not linger until their own key is
            // requested again.
            let expired_keys: Vec<ConnectionKey> = sessions
                .iter()
                .filter(|(_, entry)| entry.last_used.elapsed() > SFTP_POOL_IDLE_TTL)
                .map(|(key, _)| key.clone())
                .collect();
            for expired_key in expired_keys {
                if let Some(entry) = sessions.remove(&expired_key) {
                    debug!(
                        "SFTP pool entry evicted after idle TTL {}",
                        expired_key.label()
                    );
                    evicted.push(entry);
                }
            }
            sessions.get_mut(&key).map(|entry| {
                entry.last_used = Instant::now();
                (entry.connection.clone(), entry.last_verified.elapsed())
            })
        };
        // Evicted entries are disconnected in the background outside the pool
        // lock so tearing down an unrelated host never blocks this lookup or
        // delays abort checks.
        disconnect_entries_in_background(evicted);
        ensure_pool_lookup_not_aborted(abort_flag)?;

        let (connection, verified_idle) = match found {
            Some(found) => found,
            None => {
                debug!("SFTP pool miss {}", key.label());
                return Ok(None);
            }
        };

        // Throttle health checks: an entry verified inside the recent window
        // is trusted without a realpath round-trip on the get() hot path.
        if should_health_check(verified_idle) {
            if !connection_is_healthy(&connection, abort_flag)? {
                warn!("SFTP pool health check failed {}", key.label());
                self.remove_if_same(&key, &connection);
                return Ok(None);
            }
            self.mark_verified(&key, &connection);
        }

        debug!("SFTP pool hit {}", key.label());
        Ok(Some(connection))
    }

    pub(crate) fn get_or_insert(
        &self,
        key: &ConnectionKey,
        new_connection: Arc<Mutex<ConnectedSftp>>,
    ) -> Arc<Mutex<ConnectedSftp>> {
        let mut evicted = Vec::new();
        let connection = {
            let mut sessions = self.lock_sessions();
            if !sessions.contains_key(key) && sessions.len() >= MAX_SFTP_POOL_ENTRIES {
                let expired_keys: Vec<ConnectionKey> = sessions
                    .iter()
                    .filter(|(_, entry)| entry.last_used.elapsed() > SFTP_POOL_IDLE_TTL)
                    .map(|(k, _)| k.clone())
                    .collect();
                for expired_key in expired_keys {
                    if let Some(entry) = sessions.remove(&expired_key) {
                        evicted.push(entry);
                    }
                }
                while sessions.len() >= MAX_SFTP_POOL_ENTRIES {
                    let Some(lru_key) = sessions
                        .iter()
                        .min_by_key(|(_, entry)| entry.last_used)
                        .map(|(k, _)| k.clone())
                    else {
                        break;
                    };
                    if let Some(entry) = sessions.remove(&lru_key) {
                        debug!("SFTP pool entry evicted at capacity {}", lru_key.label());
                        evicted.push(entry);
                    }
                }
            }
            let entry = match sessions.entry(key.clone()) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => {
                    info!("SFTP pool connection inserted {}", key.label());
                    let now = Instant::now();
                    entry.insert(PooledEntry {
                        connection: new_connection,
                        last_used: now,
                        last_verified: now,
                    })
                }
            };
            entry.last_used = Instant::now();
            entry.connection.clone()
        };
        disconnect_entries_in_background(evicted);
        connection
    }

    pub(crate) fn invalidate(&self, request: &RemoteConnectionRequest) {
        let key = connection_key(request);
        // Lock `in_flight` before `sessions` (same order as `finish_connect`)
        // so an in-progress handshake cannot publish a stale connection back
        // into the pool after explicit invalidation/disconnect.
        let mut in_flight = self
            .in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let cancelled_in_flight = in_flight.remove(&key).is_some();
        let removed = self.lock_sessions().remove(&key);
        let removed_interactive = self.lock_interactive().remove(&key).unwrap_or_default();
        drop(in_flight);
        if removed.is_some() || !removed_interactive.is_empty() || cancelled_in_flight {
            debug!("SFTP pool connection invalidated {}", key.label());
        }
        // Disconnect and drop in the background outside the pool lock so a slow
        // or stalled session never blocks the invalidating caller.
        let mut to_disconnect: Vec<PooledEntry> = removed.into_iter().collect();
        to_disconnect.extend(removed_interactive);
        disconnect_entries_in_background(to_disconnect);
    }

    /// Invalidates a pooled session only if it is still the exact instance
    /// observed by the failing caller, preventing a stale error from evicting a
    /// freshly established healthy replacement connection.
    pub(crate) fn invalidate_if_same(
        &self,
        request: &RemoteConnectionRequest,
        used: &Arc<Mutex<ConnectedSftp>>,
    ) {
        let key = connection_key(request);
        self.remove_if_same(&key, used);
    }

    /// Claim the right to establish a connection for `key`. Concurrent callers
    /// receive [`ConnectClaim::Follower`] and must wait on the slot instead of
    /// running their own handshake (prevents duplicate handshakes from the
    /// get()-miss/get_or_insert race).
    pub(crate) fn begin_connect(&self, key: &ConnectionKey) -> ConnectClaim {
        let mut in_flight = self
            .in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match in_flight.entry(key.clone()) {
            Entry::Occupied(entry) => ConnectClaim::Follower(entry.get().clone()),
            Entry::Vacant(entry) => {
                let slot = Arc::new(ConnectSlot::new());
                entry.insert(slot.clone());
                ConnectClaim::Leader(ConnectLeaderGuard {
                    in_flight: self.in_flight.clone(),
                    key: key.clone(),
                    slot,
                })
            }
        }
    }

    /// Leader-side completion: publish the outcome to waiting followers and
    /// release the in-flight slot. On success the connection is also inserted
    /// into the pool.
    pub(crate) fn finish_connect(
        &self,
        leader: &ConnectLeaderGuard,
        result: Result<Arc<Mutex<ConnectedSftp>>, ConnectionError>,
    ) -> Result<Arc<Mutex<ConnectedSftp>>, ConnectionError> {
        debug_assert!(Arc::ptr_eq(&self.in_flight, &leader.in_flight));
        let mut in_flight = self
            .in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let owns_generation = connect_generation_is_current(&in_flight, leader);
        // Only the generation that still owns the in-flight key may publish to
        // the reusable pool. A follower timeout can release an old slot and let
        // a replacement handshake start; if that old leader later succeeds, it
        // may still satisfy followers attached to its own slot, but must not
        // displace or become the reusable result of the replacement generation.
        // For the current generation, insert before releasing the in-flight
        // slot so another caller cannot observe both maps empty and start a
        // redundant handshake.
        let result = result.map(|connection| {
            publish_connection_if_current(owns_generation, connection, |connection| {
                self.get_or_insert(&leader.key, connection)
            })
        });
        let mut state = leader
            .slot
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *state = match &result {
            Ok(connection) => ConnectState::Ready(connection.clone()),
            Err(error) => ConnectState::Failed(error.clone()),
        };
        // Keep this generation claimed until after its outcome is visible to
        // every existing follower. A timed-out generation may already have
        // been replaced; in that case it publishes only to its own Arc and must
        // leave the replacement in the map untouched.
        if owns_generation {
            in_flight.remove(&leader.key);
        }
        drop(in_flight);
        drop(state);
        leader.slot.ready.notify_all();
        result
    }

    /// Follower-side wait: block until the leader publishes the outcome. Times
    /// out after [`SFTP_CONNECT_WAIT_TIMEOUT`] as a backstop: the stuck slot is
    /// released so the next caller can become the leader and retry.
    pub(crate) fn wait_connect(
        &self,
        key: &ConnectionKey,
        slot: Arc<ConnectSlot>,
        abort_flag: Option<&AtomicBool>,
    ) -> Result<Arc<Mutex<ConnectedSftp>>, ConnectionError> {
        let deadline = Instant::now() + SFTP_CONNECT_WAIT_TIMEOUT;
        let mut state = slot
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            // Cancellation belongs only to this follower. The shared leader and
            // its other followers remain untouched and may still reuse the
            // connection when the handshake completes.
            ensure_pool_lookup_not_aborted(abort_flag)?;
            match &*state {
                ConnectState::Pending => {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    let (new_state, _) = slot
                        .ready
                        .wait_timeout(state, follower_wait_slice(remaining))
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    state = new_state;
                }
                ConnectState::Ready(connection) => return Ok(connection.clone()),
                ConnectState::Failed(error) => return Err(error.clone()),
            }
        }
        drop(state);
        let mut in_flight = self
            .in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if in_flight
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, &slot))
        {
            warn!(
                "SFTP connect wait timed out {}; releasing slot",
                key.label()
            );
            in_flight.remove(key);
        }
        Err(ConnectionError::Other {
            message: "timed out waiting for the concurrent connection attempt".to_string(),
        })
    }

    fn mark_verified(&self, key: &ConnectionKey, expected: &Arc<Mutex<ConnectedSftp>>) {
        let mut sessions = self.lock_sessions();
        if let Some(entry) = sessions
            .get_mut(key)
            .filter(|entry| Arc::ptr_eq(&entry.connection, expected))
        {
            entry.last_verified = Instant::now();
        }
    }

    fn remove_if_same(&self, key: &ConnectionKey, expected: &Arc<Mutex<ConnectedSftp>>) {
        let removed = {
            let mut sessions = self.lock_sessions();
            if sessions
                .get(key)
                .is_some_and(|entry| Arc::ptr_eq(&entry.connection, expected))
            {
                sessions.remove(key)
            } else {
                None
            }
        };
        // Disconnect and drop in the background outside the pool lock.
        disconnect_entries_in_background(removed.into_iter().collect());
    }

    fn lock_sessions(&self) -> MutexGuard<'_, HashMap<ConnectionKey, PooledEntry>> {
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_interactive(&self) -> MutexGuard<'_, HashMap<ConnectionKey, Vec<PooledEntry>>> {
        self.interactive
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn publish_connection_if_current<T>(
    owns_generation: bool,
    connection: T,
    publish: impl FnOnce(T) -> T,
) -> T {
    if owns_generation {
        publish(connection)
    } else {
        connection
    }
}

fn connect_generation_is_current(
    in_flight: &HashMap<ConnectionKey, Arc<ConnectSlot>>,
    leader: &ConnectLeaderGuard,
) -> bool {
    in_flight
        .get(&leader.key)
        .is_some_and(|current| Arc::ptr_eq(current, &leader.slot))
}

fn follower_wait_slice(remaining: Duration) -> Duration {
    remaining.min(SFTP_CONNECT_WAIT_POLL_INTERVAL)
}

/// A pooled connection is re-verified only once it has not been successfully
/// verified within this window; recently used entries skip the round-trip.
fn should_health_check(since_last_verified: Duration) -> bool {
    since_last_verified >= SFTP_POOL_HEALTH_CHECK_IDLE
}

fn connection_is_healthy(
    connection: &Arc<Mutex<ConnectedSftp>>,
    abort_flag: Option<&AtomicBool>,
) -> Result<bool, ConnectionError> {
    let connected = connection
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    run_health_probe_after_lock(connected, abort_flag, |connected| {
        // Probe the root directory: realpath(".") fails on restricted servers
        // whose SFTP subsystem cannot resolve the user's home-relative cwd.
        connected.session.authenticated() && connected.sftp.realpath(Path::new("/")).is_ok()
    })
}

fn run_health_probe_after_lock<T>(
    connected: MutexGuard<'_, T>,
    abort_flag: Option<&AtomicBool>,
    probe: impl FnOnce(&T) -> bool,
) -> Result<bool, ConnectionError> {
    // The flag can become set while this caller is blocked on the shared
    // connection mutex. Re-check only after acquiring it and immediately before
    // the network probe so a superseded directory request does no stale I/O.
    ensure_pool_lookup_not_aborted(abort_flag)?;
    Ok(probe(&connected))
}

fn ensure_pool_lookup_not_aborted(abort_flag: Option<&AtomicBool>) -> Result<(), ConnectionError> {
    if abort_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return Err(ConnectionError::Other {
            message: SFTP_POOL_GET_ABORTED_MESSAGE.to_string(),
        });
    }
    Ok(())
}

impl ConnectionKey {
    fn label(&self) -> String {
        format!("{}@{}:{}", self.username, self.host, self.port)
    }

    pub(crate) fn jump_host_key(jump_host: Option<&JumpHostConfig>) -> Option<JumpHostKey> {
        jump_host.map(|jump_host| JumpHostKey {
            host: jump_host.host.clone(),
            port: jump_host.port,
            username: jump_host.username.clone(),
            auth_method: jump_host.auth_method,
            password_hash: hash_secret(jump_host.password.as_deref()),
            private_key_data_hash: hash_secret(jump_host.private_key_data.as_deref()),
            passphrase_hash: hash_secret(jump_host.passphrase.as_deref()),
        })
    }
}

pub(crate) fn connection_key(request: &RemoteConnectionRequest) -> ConnectionKey {
    ConnectionKey {
        host: request.host.clone(),
        port: request.port,
        username: request.username.clone(),
        auth_method: request.auth_method,
        password_hash: hash_secret(request.password.as_deref()),
        private_key_data_hash: hash_secret(request.private_key_data.as_deref()),
        passphrase_hash: hash_secret(request.passphrase.as_deref()),
        identity_files: request.identity_files.clone(),
        jump_host: ConnectionKey::jump_host_key(request.jump_host.as_ref()),
    }
}

fn hash_secret(value: Option<&str>) -> String {
    let mut hasher = Sha256::new();
    match value {
        None => hasher.update(b"N"),
        Some("") => hasher.update(b"E"),
        Some(v) => {
            hasher.update(b"V:");
            hasher.update(v.as_bytes());
        }
    }
    // digest 0.11 的 Array 不再实现 LowerHex，手动做 hex 编码。
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    include!("tests/sftp_pool.rs");
}
