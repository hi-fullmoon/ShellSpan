use crate::connection::{
    connect_sftp, connect_sftp_with_abort, connect_ssh_session_with_abort, TransferTimeoutGuard,
};
use crate::db::SftpRemoteOrphanKind;
use crate::directory_request_registry::{
    ensure_directory_request_current, with_connection_lock_if_current,
};
use crate::identity_cache::RemoteIdentityCache;
use crate::local_fs::{
    analyze_editable_utf8_bytes, compute_sha256_hex, encode_editable_text_bytes,
    EDIT_REMOTE_FILE_SIZE_LIMIT,
};
use crate::models::{
    CopyRemotePathRequest, CopyRemoteToRemoteRequest, CreateRemoteEntryKind,
    CreateRemoteEntryRequest, DeleteProgressTracker, DeleteRemotePathRequest,
    DownloadProgressTracker, DownloadRemotePathsRequest, DownloadScanStats, FileEditReadOnlyReason,
    OpenRemoteFileRequest, RawFilePreviewResponse, ReadEditableFileResponse, ReadRemoteFileRequest,
    RemoteConnectionRequest, RemoteCopyProgressTracker, RemoteCopyScanStats,
    RemoteDirectoryListing, RemoteDirectoryRequest, RemoteEntryOwners, RemoteEntryOwnersRequest,
    RemoteFileEntry, RemoteFileKind, RemoteFsError, RenameRemotePathRequest, TextLineEnding,
    TransferBatchResult, TransferEventEmitter, TransferItemResult, TransferItemStatus,
    TransferProgressPhase, UpdateRemotePermissionsRequest, UploadConflictPolicy,
    UploadLocalPathsRequest, UploadProgressTracker, UploadScanStats, WriteFileResponse,
    WriteRemoteFileRequest, REMOTE_FILE_READ_CANCELLED_MESSAGE,
};
use crate::portable_local_path;
use crate::posix_join;
use crate::sftp_orphans::{
    normalize_sftp_orphan_path, SftpOrphanContext, SftpOrphanLease, SftpOrphanRegistry,
};
use crate::sftp_pool::{connection_key, SftpPool, SftpTransferLimiter};
use base64::Engine;
use libssh2_sys::{
    LIBSSH2_ERROR_CHANNEL_CLOSED, LIBSSH2_ERROR_CHANNEL_EOF_SENT, LIBSSH2_ERROR_EAGAIN,
    LIBSSH2_ERROR_FILE, LIBSSH2_ERROR_SOCKET_DISCONNECT, LIBSSH2_ERROR_SOCKET_RECV,
    LIBSSH2_ERROR_SOCKET_SEND, LIBSSH2_ERROR_SOCKET_TIMEOUT, LIBSSH2_ERROR_TIMEOUT,
    LIBSSH2_FX_NO_SUCH_FILE,
};
use log::{info, warn};
use ssh2::{ErrorCode, FileStat, OpenFlags, OpenType, RenameFlags, Session, Sftp};
use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    ffi::OsString,
    fs,
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering as AtomicOrdering},
        Arc,
    },
    thread,
    time::{Duration, Instant, SystemTime},
};
use tauri::AppHandle;
use uuid::Uuid;

#[cfg(test)]
static TEST_TRANSFER_METRIC_RECORDS: std::sync::Mutex<Vec<String>> =
    std::sync::Mutex::new(Vec::new());

const OPEN_TEMP_RETENTION: Duration = Duration::from_secs(60 * 60 * 24);
const OPEN_TEMP_MAX_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_REMOTE_RECURSION_DEPTH: u32 = 512;
const MAX_LOCAL_UPLOAD_RECURSION_DEPTH: u32 = 512;
const MAX_REMOTE_DIRECTORY_ENTRIES: usize = 100_000;
const MAX_REMOTE_TRANSFER_MANIFEST_ENTRIES: usize = 200_000;
const REMOTE_EDIT_HASH_EXEC_THRESHOLD: u64 = 64 * 1024;
const REMOTE_CLEANUP_BATCH_SIZE: usize = 512;
const MAX_CLEANUP_FAILURES_PER_DIR: usize = 32;
const OPEN_FILE_SIZE_LIMIT: u64 = 200 * 1024 * 1024;
const REMOTE_FILE_READ_BUFFER_SIZE: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteFileReadConnectionMode {
    Dedicated,
}

// File reads can be long enough to make the shared browsing connection
// unusable. Keeping these choices explicit makes it difficult to accidentally
// route either path back through the pooled per-host mutex.
const OPEN_REMOTE_FILE_CONNECTION_MODE: RemoteFileReadConnectionMode =
    RemoteFileReadConnectionMode::Dedicated;
const PREVIEW_REMOTE_FILE_CONNECTION_MODE: RemoteFileReadConnectionMode =
    RemoteFileReadConnectionMode::Dedicated;

struct OpenTempDirectory {
    path: PathBuf,
    preserve: bool,
}

fn prepare_private_open_root(path: &Path) -> Result<(), RemoteFsError> {
    fs::create_dir_all(path).map_err(|error| RemoteFsError::Other {
        message: format!("failed to create temp directory: {error}"),
    })?;
    let metadata = fs::symlink_metadata(path).map_err(|error| RemoteFsError::Other {
        message: format!("failed to inspect temp directory: {error}"),
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(RemoteFsError::Other {
            message: "remote open temp path is not a private directory".to_string(),
        });
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        // SAFETY: geteuid has no preconditions and does not dereference memory.
        let effective_user_id = unsafe { libc::geteuid() };
        if metadata.uid() != effective_user_id {
            return Err(RemoteFsError::Other {
                message: "remote open temp directory belongs to another user".to_string(),
            });
        }
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|error| {
            RemoteFsError::Other {
                message: format!("failed to secure temp directory: {error}"),
            }
        })?;
    }
    Ok(())
}

fn create_private_open_temp_file(path: &Path) -> Result<fs::File, RemoteFsError> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map_err(|error| RemoteFsError::Other {
        message: format!("failed to prepare local temp file: {error}"),
    })
}

fn open_temp_file_name(remote_path: &str) -> String {
    // SFTP paths use POSIX separators, including when ShellSpan runs on Windows.
    let name = remote_path.rsplit('/').next().unwrap_or_default();
    if matches!(name, "" | "." | "..") || name.contains('\0') {
        return "remote-file".to_owned();
    }

    #[cfg(windows)]
    return windows_open_file_name(name);

    #[cfg(not(windows))]
    name.to_owned()
}

#[cfg(any(windows, test))]
fn windows_open_file_name(name: &str) -> String {
    static DEVICE_NAMES: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)",
        )
        .expect("Windows device-name pattern is valid")
    });

    let name: String = name
        .chars()
        .map(|character| {
            if character < '\u{20}'
                || matches!(
                    character,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
                )
            {
                '_'
            } else {
                character
            }
        })
        .collect();
    let name = name.trim_end_matches([' ', '.']);
    if name.is_empty() {
        return "remote-file".to_owned();
    }
    if DEVICE_NAMES.is_match(name) {
        return format!("_{name}");
    }
    name.to_owned()
}

impl OpenTempDirectory {
    fn create(open_root: &Path) -> Result<Self, RemoteFsError> {
        let path = open_root.join(Uuid::new_v4().to_string());
        let mut directory = fs::DirBuilder::new();
        directory.recursive(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            directory.mode(0o700);
        }
        // Register cleanup only after creating a new directory. A UUID collision
        // must leave the existing copy untouched.
        directory
            .create(&path)
            .map_err(|error| RemoteFsError::Other {
                message: format!("failed to create remote open copy directory: {error}"),
            })?;
        Ok(Self {
            path,
            preserve: false,
        })
    }

    fn preserve(mut self) {
        self.preserve = true;
    }
}

impl Drop for OpenTempDirectory {
    fn drop(&mut self) {
        if self.preserve {
            return;
        }
        if let Err(error) = fs::remove_dir_all(&self.path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                warn!(
                    "failed to remove incomplete remote open copy directory path={}: {error}",
                    self.path.display()
                );
            }
        }
    }
}

fn ensure_remote_file_read_not_cancelled(cancel_flag: &AtomicBool) -> Result<(), RemoteFsError> {
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        Err(RemoteFsError::Other {
            message: REMOTE_FILE_READ_CANCELLED_MESSAGE.to_string(),
        })
    } else {
        Ok(())
    }
}

fn remote_file_read_cancelled_io_error() -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::Interrupted,
        REMOTE_FILE_READ_CANCELLED_MESSAGE,
    )
}

/// Copies a remote read in bounded chunks and observes cancellation before and
/// after every potentially blocking read. `limit` is used by preview reads to
/// fetch at most one byte beyond their display limit.
fn copy_remote_file_read_with_cancellation<R, W>(
    reader: &mut R,
    writer: &mut W,
    limit: Option<u64>,
    cancel_flag: &AtomicBool,
) -> std::io::Result<u64>
where
    R: Read,
    W: Write,
{
    let mut copied = 0_u64;
    let mut buffer = [0_u8; REMOTE_FILE_READ_BUFFER_SIZE];
    loop {
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(remote_file_read_cancelled_io_error());
        }
        let remaining = limit.map_or(u64::MAX, |limit| limit.saturating_sub(copied));
        if remaining == 0 {
            return Ok(copied);
        }
        let read_size = remaining.min(buffer.len() as u64) as usize;
        let read = reader.read(&mut buffer[..read_size])?;
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(remote_file_read_cancelled_io_error());
        }
        if read == 0 {
            return Ok(copied);
        }
        writer.write_all(&buffer[..read])?;
        copied = copied.saturating_add(read as u64);
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(remote_file_read_cancelled_io_error());
        }
    }
}

fn map_remote_file_read_io_error(
    error: std::io::Error,
    cancel_flag: &AtomicBool,
    context: &str,
) -> RemoteFsError {
    if cancel_flag.load(AtomicOrdering::SeqCst)
        || (error.kind() == std::io::ErrorKind::Interrupted
            && error.to_string() == REMOTE_FILE_READ_CANCELLED_MESSAGE)
    {
        RemoteFsError::Other {
            message: REMOTE_FILE_READ_CANCELLED_MESSAGE.to_string(),
        }
    } else {
        RemoteFsError::Other {
            message: format!("{context}: {error}"),
        }
    }
}

fn copy_remote_file_for_open_with_limit<R, W>(
    reader: &mut R,
    writer: &mut W,
    limit: u64,
    cancel_flag: &AtomicBool,
) -> Result<u64, RemoteFsError>
where
    R: Read,
    W: Write,
{
    let copied = copy_remote_file_read_with_cancellation(
        reader,
        writer,
        Some(limit.saturating_add(1)),
        cancel_flag,
    )
    .map_err(|error| {
        map_remote_file_read_io_error(error, cancel_flag, "failed to download remote file")
    })?;
    if copied > limit {
        return Err(RemoteFsError::Other {
            message: format!("file too large to open: more than {limit} bytes"),
        });
    }
    Ok(copied)
}

/// Attempts per file before a remote copy gives up; retries resume from the
/// temp file, so they only re-send what never reached the destination.
const REMOTE_COPY_MAX_ATTEMPTS: u32 = 3;
const REMOTE_COPY_RETRY_BACKOFF_BASE_MS: u64 = 500;
#[cfg(test)]
const MIN_TRANSFER_BUFFER_SIZE: usize = 64 * 1024;
#[cfg(test)]
const MAX_TRANSFER_BUFFER_SIZE: usize = 2 * 1024 * 1024;
const DEFAULT_TRANSFER_BUFFER_SIZE: usize = 256 * 1024;
#[cfg(test)]
const TEST_TRANSFER_BUFFER_SIZE_ENV: &str = "SHELLSPAN_SFTP_BENCH_TRANSFER_BUFFER_BYTES";

#[cfg(test)]
fn validate_transfer_buffer_size(size: usize) -> Result<usize, String> {
    if (MIN_TRANSFER_BUFFER_SIZE..=MAX_TRANSFER_BUFFER_SIZE).contains(&size) {
        Ok(size)
    } else {
        Err(format!(
            "transfer buffer size must be between {MIN_TRANSFER_BUFFER_SIZE} and {MAX_TRANSFER_BUFFER_SIZE} bytes"
        ))
    }
}

fn transfer_buffer_size() -> usize {
    #[cfg(test)]
    if let Ok(value) = std::env::var(TEST_TRANSFER_BUFFER_SIZE_ENV) {
        let size = value.parse::<usize>().unwrap_or_else(|error| {
            panic!("invalid {TEST_TRANSFER_BUFFER_SIZE_ENV} value {value:?}: {error}")
        });
        return validate_transfer_buffer_size(size).unwrap_or_else(|message| {
            panic!("invalid {TEST_TRANSFER_BUFFER_SIZE_ENV} value {value:?}: {message}")
        });
    }

    DEFAULT_TRANSFER_BUFFER_SIZE
}

fn new_transfer_buffer() -> Vec<u8> {
    vec![0; transfer_buffer_size()]
}

#[derive(Debug)]
enum TransferChunkError {
    Read(io::Error),
    Write(io::Error),
}

/// Reads one chunk and writes every byte before returning. `write_all` is
/// intentional: SFTP and filesystem writers may accept only a prefix even
/// when the reusable caller buffer is much larger than one protocol packet.
fn transfer_chunk<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    buffer: &mut [u8],
) -> Result<usize, TransferChunkError> {
    let read = reader.read(buffer).map_err(TransferChunkError::Read)?;
    if read > 0 {
        writer
            .write_all(&buffer[..read])
            .map_err(TransferChunkError::Write)?;
    }
    Ok(read)
}

#[derive(Clone, Copy)]
enum TransferPhase {
    Connect,
    Scan,
    Transfer,
    Finalize,
}

struct TransferBatchMetrics {
    operation: &'static str,
    operation_id: String,
    started_at: Instant,
    phase_started_at: Instant,
    current_phase: Option<TransferPhase>,
    connect: Duration,
    scan: Duration,
    transfer: Duration,
    finalize: Duration,
    total_bytes: u64,
    total_files: u64,
    logged: bool,
}

impl TransferBatchMetrics {
    fn new(operation: &'static str, operation_id: String) -> Self {
        let now = Instant::now();
        Self {
            operation,
            operation_id,
            started_at: now,
            phase_started_at: now,
            current_phase: Some(TransferPhase::Connect),
            connect: Duration::ZERO,
            scan: Duration::ZERO,
            transfer: Duration::ZERO,
            finalize: Duration::ZERO,
            total_bytes: 0,
            total_files: 0,
            logged: false,
        }
    }

    fn start_phase(&mut self, phase: TransferPhase) {
        self.finish_current_phase();
        self.current_phase = Some(phase);
        self.phase_started_at = Instant::now();
    }

    fn set_inventory(&mut self, total_bytes: u64, total_files: u64) {
        self.total_bytes = total_bytes;
        self.total_files = total_files;
    }

    fn finish(&mut self, status: &'static str) {
        self.finish_current_phase();
        self.log(status);
        self.logged = true;
    }

    fn finish_current_phase(&mut self) {
        let Some(phase) = self.current_phase.take() else {
            return;
        };
        let elapsed = self.phase_started_at.elapsed();
        match phase {
            TransferPhase::Connect => self.connect += elapsed,
            TransferPhase::Scan => self.scan += elapsed,
            TransferPhase::Transfer => self.transfer += elapsed,
            TransferPhase::Finalize => self.finalize += elapsed,
        }
    }

    fn log(&self, status: &'static str) {
        let record = self.record(status);
        info!("{record}");
        #[cfg(test)]
        TEST_TRANSFER_METRIC_RECORDS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(record);
    }

    fn record(&self, status: &'static str) -> String {
        let total = self.started_at.elapsed();
        let throughput_bytes_per_second = throughput_bytes_per_second(self.total_bytes, total);
        format!(
            "sftp_transfer_metrics operation={} operation_id={:?} status={} connect_us={} scan_us={} transfer_us={} finalize_us={} total_us={} total_bytes={} file_count={} throughput_bytes_per_second={}",
            self.operation,
            self.operation_id,
            status,
            self.connect.as_micros(),
            self.scan.as_micros(),
            self.transfer.as_micros(),
            self.finalize.as_micros(),
            total.as_micros(),
            self.total_bytes,
            self.total_files,
            throughput_bytes_per_second,
        )
    }
}

impl Drop for TransferBatchMetrics {
    fn drop(&mut self) {
        if !self.logged {
            self.finish_current_phase();
            self.log("failed");
        }
    }
}

fn throughput_bytes_per_second(total_bytes: u64, elapsed: Duration) -> u64 {
    let elapsed_nanos = elapsed.as_nanos();
    if total_bytes == 0 || elapsed_nanos == 0 {
        return 0;
    }
    ((u128::from(total_bytes) * 1_000_000_000) / elapsed_nanos).min(u128::from(u64::MAX)) as u64
}

fn transfer_batch_status(batch: &TransferBatchResult) -> &'static str {
    let failed = batch
        .items
        .iter()
        .filter(|item| item.status == TransferItemStatus::Failed)
        .count();
    if failed == 0 {
        "completed"
    } else if failed == batch.items.len() {
        "failed"
    } else {
        "partial"
    }
}

pub(crate) fn remote_fs_error_message(error: &RemoteFsError) -> String {
    match error {
        RemoteFsError::Other { message } => message.clone(),
        other => format!("{other:?}"),
    }
}

fn is_libssh2_connection_session_code(code: i32) -> bool {
    matches!(
        code,
        -1 | LIBSSH2_ERROR_SOCKET_SEND
            | LIBSSH2_ERROR_TIMEOUT
            | LIBSSH2_ERROR_SOCKET_DISCONNECT
            | LIBSSH2_ERROR_CHANNEL_CLOSED
            | LIBSSH2_ERROR_CHANNEL_EOF_SENT
            | LIBSSH2_ERROR_SOCKET_TIMEOUT
            | LIBSSH2_ERROR_EAGAIN
            | LIBSSH2_ERROR_SOCKET_RECV
    )
}

fn contains_libssh2_connection_session_error(lower: &str) -> bool {
    let mut rest = lower;
    while let Some(start) = rest.find("[session(") {
        let after_prefix = &rest[start + "[session(".len()..];
        let Some(end) = after_prefix.find(")]") else {
            break;
        };
        if let Ok(code) = after_prefix[..end].trim().parse::<i32>() {
            if is_libssh2_connection_session_code(code) {
                return true;
            }
        }
        rest = &after_prefix[end + 2..];
    }
    false
}

pub(crate) fn is_connection_error(error: &RemoteFsError) -> bool {
    let message = match error {
        RemoteFsError::Other { message } => message.as_str(),
        _ => return false,
    };
    let lower = message.to_ascii_lowercase();
    contains_libssh2_connection_session_error(&lower)
        || lower.contains("ssh transport disconnected")
        || lower.contains("transport read")
        || lower.contains("connection reset")
        || lower.contains("connection aborted")
        || lower.contains("broken pipe")
        || lower.contains("draining incoming flow")
        || lower.contains("socket error")
        || lower.contains("failed reading from socket")
        || lower.contains("socket closed")
        || lower.contains("socket disconnect")
        || lower.contains("socket disconnected")
        || lower.contains("socket send failure")
        || lower.contains("error receiving on socket")
        || lower.contains("bad socket")
        || lower.contains("connection lost")
        || lower.contains("no connection")
        || lower.contains("timed out")
}

/// Validates and normalizes a remote POSIX path at the Tauri boundary.
/// Rejects empty paths, NUL bytes, non-absolute paths, `.`/`..` traversal
/// segments, and (when `allow_root` is false) the root directory `/`.
/// Trailing slashes are stripped so `lstat` does not dereference directory symlinks.
pub(crate) fn validate_remote_path(path: &str, allow_root: bool) -> Result<String, RemoteFsError> {
    if path.trim().is_empty() {
        return Err(RemoteFsError::Other {
            message: "remote path cannot be empty".to_string(),
        });
    }
    if path.contains('\0') {
        return Err(RemoteFsError::Other {
            message: "remote path cannot contain NUL bytes".to_string(),
        });
    }
    if !path.starts_with('/') {
        return Err(RemoteFsError::Other {
            message: format!("remote path must be absolute: {path}"),
        });
    }
    let normalized = path.trim_end_matches('/');
    let normalized = if normalized.is_empty() {
        "/"
    } else {
        normalized
    };
    if normalized
        .split('/')
        .any(|segment| segment == "." || segment == "..")
    {
        return Err(RemoteFsError::Other {
            message: format!("remote path cannot contain '.' or '..' segments: {path}"),
        });
    }
    if !allow_root && normalized == "/" {
        return Err(RemoteFsError::Other {
            message: "refusing to operate on remote root directory '/'".to_string(),
        });
    }
    Ok(normalized.to_string())
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn transfer_batch_has_connection_error(batch: &TransferBatchResult) -> bool {
    batch.items.iter().any(|item| {
        item.status == TransferItemStatus::Failed
            && item.error.as_ref().is_some_and(|message| {
                is_connection_error(&RemoteFsError::Other {
                    message: message.clone(),
                })
            })
    })
}

pub(crate) fn list_remote_directory_blocking(
    request: RemoteDirectoryRequest,
    pool: Option<&SftpPool>,
    cache: Option<&RemoteIdentityCache>,
    known_hosts: Option<&Path>,
    orphans: Option<&SftpOrphanRegistry>,
    superseded: &AtomicBool,
) -> Result<RemoteDirectoryListing, RemoteFsError> {
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_list_directory(request, cache, orphans, superseded);
    }
    let connection = request.connection.clone();
    let mut used_connection = None;
    let result = list_remote_directory_inner(
        request,
        pool,
        cache,
        known_hosts,
        orphans,
        superseded,
        &mut used_connection,
    );
    if let Err(ref error) = result {
        if let (Some(pool), Some(used)) = (pool, used_connection.as_ref()) {
            if is_connection_error(error) {
                pool.invalidate_if_same(&connection, used);
            }
        }
    }
    result
}

pub(crate) fn inspect_path_kind(
    connection: &RemoteConnectionRequest,
    path: &str,
    pool: &SftpPool,
    known_hosts: &Path,
) -> Option<RemoteFileKind> {
    if connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        let client = crate::system_ssh::sftp::acquire_pooled_system_sftp(
            connection,
            crate::system_ssh::ControlMasterManager::global(),
            None,
        )
        .ok()?;
        let stat = client.lock().ok()?.stat(Path::new(path), None).ok()?;
        return match kind_from_permissions(stat.perm) {
            kind @ (RemoteFileKind::File | RemoteFileKind::Directory) => Some(kind),
            _ => None,
        };
    }
    let connected = connect_sftp(connection, Some(pool), Some(known_hosts)).ok()?;
    let stat = connected.lock().ok()?.sftp.stat(Path::new(path)).ok()?;
    match kind_from_permissions(stat.perm) {
        kind @ (RemoteFileKind::File | RemoteFileKind::Directory) => Some(kind),
        _ => None,
    }
}

fn list_remote_directory_inner(
    request: RemoteDirectoryRequest,
    pool: Option<&SftpPool>,
    cache: Option<&RemoteIdentityCache>,
    known_hosts: Option<&Path>,
    orphans: Option<&SftpOrphanRegistry>,
    superseded: &AtomicBool,
    used_connection: &mut Option<Arc<std::sync::Mutex<crate::models::ConnectedSftp>>>,
) -> Result<RemoteDirectoryListing, RemoteFsError> {
    ensure_directory_request_current(superseded)?;
    let scope = remote_identity_scope(&request.connection);
    // Listing stays on the SFTP fast path: owner/group names are applied only
    // from the identity cache (no remote exec here). The frontend lazily calls
    // resolve_remote_entry_owners for the ids that miss.
    let (mut listing, active_before) = {
        let connected =
            connect_sftp_with_abort(&request.connection, pool, known_hosts, Some(superseded));
        // If a newer pane request arrived while connect_sftp was waiting on a
        // pooled health check or handshake, supersession wins over that stale
        // request's connection result.
        ensure_directory_request_current(superseded)?;
        let connected = connected?;
        *used_connection = Some(connected.clone());
        let listing = with_connection_lock_if_current(&connected, superseded, |connected| {
            let active_before = snapshot_active_internal_paths(&request.connection, orphans);
            let listing = list_remote_directory_from_sftp(
                &connected.sftp,
                request.path.as_deref(),
                superseded,
            )?;
            Ok((listing, active_before))
        });
        ensure_directory_request_current(superseded)?;
        listing?
    };
    ensure_directory_request_current(superseded)?;
    let active_after = snapshot_active_internal_paths(&request.connection, orphans);
    filter_active_internal_entries(&active_before, &active_after, &mut listing.entries);
    apply_cached_entry_owner_names(&scope, cache, &mut listing.entries);

    Ok(listing)
}

fn snapshot_active_internal_paths(
    connection: &RemoteConnectionRequest,
    orphans: Option<&SftpOrphanRegistry>,
) -> HashSet<String> {
    let Some(orphans) = orphans else {
        return HashSet::new();
    };
    let host_key = SftpTransferLimiter::host_bucket_key(connection);
    orphans.active_paths_for_host(&host_key)
}

fn filter_active_internal_entries(
    active_before: &HashSet<String>,
    active_after: &HashSet<String>,
    entries: &mut Vec<RemoteFileEntry>,
) {
    if active_before.is_empty() && active_after.is_empty() {
        return;
    }
    entries.retain(|entry| {
        if !entry.name.starts_with(".shellspan-") {
            return true;
        }
        let normalized = normalize_sftp_orphan_path(&entry.path);
        !active_before.contains(&normalized) && !active_after.contains(&normalized)
    });
}

// Applies cached uid/gid names to listing entries without any remote exec;
// entries whose ids are not cached keep `None` and the UI falls back to the
// numeric id until resolve_remote_entry_owners fills them in.
fn apply_cached_entry_owner_names(
    scope: &str,
    cache: Option<&RemoteIdentityCache>,
    entries: &mut [RemoteFileEntry],
) {
    let Some(cache) = cache else {
        return;
    };
    let owner_ids = entries
        .iter()
        .filter_map(|entry| entry.owner_uid)
        .collect::<HashSet<_>>();
    let group_ids = entries
        .iter()
        .filter_map(|entry| entry.group_gid)
        .collect::<HashSet<_>>();
    let (owner_names, _) =
        lookup_cached_identity_names(scope, Some(cache), &owner_ids, RemoteIdentityKind::User);
    let (group_names, _) =
        lookup_cached_identity_names(scope, Some(cache), &group_ids, RemoteIdentityKind::Group);
    for entry in entries.iter_mut() {
        entry.owner_name = entry
            .owner_uid
            .and_then(|uid| owner_names.get(&uid).cloned());
        entry.group_name = entry
            .group_gid
            .and_then(|gid| group_names.get(&gid).cloned());
    }
}

// Fast-path cache check used before acquiring an interactive connection permit
// so fully cached owner lookups never contend on per-host semaphores.
pub(crate) fn resolve_cached_remote_entry_owners(
    request: &RemoteEntryOwnersRequest,
    cache: Option<&RemoteIdentityCache>,
) -> Option<RemoteEntryOwners> {
    let scope = remote_identity_scope(&request.connection);
    let owner_ids = request.owner_ids.iter().copied().collect::<HashSet<_>>();
    let group_ids = request.group_ids.iter().copied().collect::<HashSet<_>>();
    let (owner_names, missing_owner_ids) =
        lookup_cached_identity_names(scope.as_str(), cache, &owner_ids, RemoteIdentityKind::User);
    let (group_names, missing_group_ids) =
        lookup_cached_identity_names(scope.as_str(), cache, &group_ids, RemoteIdentityKind::Group);
    if missing_owner_ids.is_empty() && missing_group_ids.is_empty() {
        Some(RemoteEntryOwners {
            owner_names,
            group_names,
        })
    } else {
        None
    }
}

// Lazy owner/group name resolution: the frontend calls this after rendering a
// listing so the readdir result is never delayed by the remote lookup exec.
pub(crate) fn resolve_remote_entry_owners_blocking(
    request: RemoteEntryOwnersRequest,
    pool: Option<&SftpPool>,
    cache: Option<&RemoteIdentityCache>,
    known_hosts: Option<&Path>,
    superseded: &AtomicBool,
) -> Result<RemoteEntryOwners, RemoteFsError> {
    ensure_directory_request_current(superseded)?;
    let scope = remote_identity_scope(&request.connection);
    let owner_ids = request.owner_ids.iter().copied().collect::<HashSet<_>>();
    let group_ids = request.group_ids.iter().copied().collect::<HashSet<_>>();

    let (mut owner_names, missing_owner_ids) =
        lookup_cached_identity_names(scope.as_str(), cache, &owner_ids, RemoteIdentityKind::User);
    let (mut group_names, missing_group_ids) =
        lookup_cached_identity_names(scope.as_str(), cache, &group_ids, RemoteIdentityKind::Group);

    if !missing_owner_ids.is_empty() || !missing_group_ids.is_empty() {
        ensure_directory_request_current(superseded)?;
        // Prefer borrowing an already-authenticated idle interactive session so
        // directory listings avoid spawning a fresh SSH handshake when one is
        // warm; otherwise open a lightweight SSH-only session (no SFTP channel).
        let pooled_interactive = match pool {
            Some(pool) => match pool.checkout_interactive(&request.connection, Some(superseded)) {
                Ok(entry) => entry,
                Err(_) => {
                    ensure_directory_request_current(superseded)?;
                    None
                }
            },
            None => None,
        };
        let mut resolved_via_pool = false;
        if let Some(connected) = pooled_interactive {
            let (completed, healthy) = {
                let guard = connected
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let completed = resolve_missing_identity_names(
                    &scope,
                    &guard.session,
                    cache,
                    &missing_owner_ids,
                    &missing_group_ids,
                    &mut owner_names,
                    &mut group_names,
                    superseded,
                    true,
                )?;
                ensure_directory_request_current(superseded)?;
                (completed, completed && guard.session.authenticated())
            };
            if healthy && !superseded.load(AtomicOrdering::SeqCst) {
                if let Some(pool) = pool {
                    pool.checkin_interactive(&request.connection, connected);
                }
            }
            resolved_via_pool = completed;
        }
        if !resolved_via_pool {
            if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
                system_openssh_resolve_missing_identity_names(
                    &scope,
                    &request.connection,
                    cache,
                    &missing_owner_ids,
                    &missing_group_ids,
                    &mut owner_names,
                    &mut group_names,
                    superseded,
                )?;
                ensure_directory_request_current(superseded)?;
            } else {
                let result = connect_ssh_session_with_abort(
                    &request.connection,
                    known_hosts,
                    Some(superseded),
                );
                ensure_directory_request_current(superseded)?;
                match result {
                    Ok((session, _jump_session)) => {
                        resolve_missing_identity_names(
                            &scope,
                            &session,
                            cache,
                            &missing_owner_ids,
                            &missing_group_ids,
                            &mut owner_names,
                            &mut group_names,
                            superseded,
                            false,
                        )?;
                        ensure_directory_request_current(superseded)?;
                    }
                    Err(error) => {
                        ensure_directory_request_current(superseded)?;
                        // Keep the numeric ids when the lookup connection fails, the
                        // same fallback as a failed lookup exec.
                        warn!("failed to reconnect for remote identity lookup: {error:?}");
                    }
                }
            }
        }
    }

    ensure_directory_request_current(superseded)?;
    Ok(RemoteEntryOwners {
        owner_names,
        group_names,
    })
}

fn remote_identity_scope(connection: &RemoteConnectionRequest) -> String {
    let mut scope = format!(
        "{}:{}:{}",
        connection.host, connection.port, connection.username
    );
    if let Some(jump) = &connection.jump_host {
        scope.push_str(&format!(
            "|jump={}:{}:{}",
            jump.host, jump.port, jump.username
        ));
    }
    scope
}

// Establishes (or health-checks) the pooled SFTP connection so the first
// directory listing does not pay the full connect cost.
pub(crate) fn warm_remote_connection_blocking(
    connection: RemoteConnectionRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
) -> Result<(), RemoteFsError> {
    if connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        crate::system_ssh::sftp::acquire_pooled_system_sftp(
            &connection,
            crate::system_ssh::ControlMasterManager::global(),
            None,
        )?;
        return Ok(());
    }
    connect_sftp(&connection, pool, known_hosts)?;
    Ok(())
}

pub(crate) fn create_remote_entry_blocking(
    request: CreateRemoteEntryRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
) -> Result<(), RemoteFsError> {
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_create_entry(request);
    }
    let connection = request.connection.clone();
    let mut used_connection = None;
    let result = create_remote_entry_inner(request, pool, known_hosts, &mut used_connection);
    if let Err(ref error) = result {
        if let (Some(pool), Some(used)) = (pool, used_connection.as_ref()) {
            if is_connection_error(error) {
                pool.invalidate_if_same(&connection, used);
            }
        }
    }
    result
}

fn create_remote_entry_inner(
    request: CreateRemoteEntryRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    used_connection: &mut Option<Arc<std::sync::Mutex<crate::models::ConnectedSftp>>>,
) -> Result<(), RemoteFsError> {
    validate_remote_name(&request.name)?;

    let connected = connect_sftp(&request.connection, pool, known_hosts)?;
    *used_connection = Some(connected.clone());
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let parent_path = Path::new(&request.parent_path);
    ensure_remote_directory(&connected.sftp, parent_path)?;

    let target_path = remote_join(parent_path, request.name.trim());
    if remote_path_exists(&connected.sftp, &target_path) {
        return Err(RemoteFsError::Other {
            message: format!(
                "remote path already exists: {}",
                path_to_string(&target_path)
            ),
        });
    }

    match request.kind {
        CreateRemoteEntryKind::Directory => {
            connected
                .sftp
                .mkdir(&target_path, 0o755)
                .map_err(|error| RemoteFsError::Other {
                    message: format!("failed to create remote directory: {error}"),
                })?
        }
        CreateRemoteEntryKind::File => {
            let mut file = connected
                .sftp
                .open_mode(
                    &target_path,
                    OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUSIVE,
                    0o644,
                    OpenType::File,
                )
                .map_err(|error| RemoteFsError::Other {
                    message: format!("failed to create remote file: {error}"),
                })?;
            file.flush().map_err(|error| RemoteFsError::Other {
                message: format!("failed to finalize remote file creation: {error}"),
            })?;
        }
    }

    Ok(())
}

pub(crate) fn rename_remote_path_blocking(
    request: RenameRemotePathRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
) -> Result<(), RemoteFsError> {
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_rename_path(request);
    }
    let connection = request.connection.clone();
    let mut used_connection = None;
    let result = rename_remote_path_inner(request, pool, known_hosts, &mut used_connection);
    if let Err(ref error) = result {
        if let (Some(pool), Some(used)) = (pool, used_connection.as_ref()) {
            if is_connection_error(error) {
                pool.invalidate_if_same(&connection, used);
            }
        }
    }
    result
}

fn rename_remote_path_inner(
    request: RenameRemotePathRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    used_connection: &mut Option<Arc<std::sync::Mutex<crate::models::ConnectedSftp>>>,
) -> Result<(), RemoteFsError> {
    validate_remote_name(&request.new_name)?;
    let validated_source = validate_remote_path(&request.path, false)?;

    let connected = connect_sftp(&request.connection, pool, known_hosts)?;
    *used_connection = Some(connected.clone());
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let source_path = Path::new(&validated_source);
    let parent_path = source_path.parent().ok_or_else(|| RemoteFsError::Other {
        message: "unable to resolve parent path for rename".to_string(),
    })?;
    let trimmed_new_name = request.new_name.trim();
    let target_path = remote_join(parent_path, trimmed_new_name);

    if source_path == target_path {
        return Ok(());
    }

    if remote_path_exists(&connected.sftp, &target_path) {
        let source_name = source_path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let is_case_only_same_entry = source_name.eq_ignore_ascii_case(trimmed_new_name)
            && safe_readdir_entries(&connected.sftp, parent_path)
                .map(|entries| {
                    !entries.iter().any(|(entry_path, _)| {
                        entry_path
                            .file_name()
                            .is_some_and(|name| name.to_string_lossy() == trimmed_new_name)
                    })
                })
                .unwrap_or(false);
        if is_case_only_same_entry {
            let temp_path = unique_remote_hidden_path(&target_path, "rename");
            connected
                .sftp
                .rename(
                    source_path,
                    &temp_path,
                    Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
                )
                .map_err(|error| RemoteFsError::Other {
                    message: format!("failed to rename remote path: {error}"),
                })?;
            if let Err(error) = connected.sftp.rename(
                &temp_path,
                &target_path,
                Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
            ) {
                let _ = connected.sftp.rename(
                    &temp_path,
                    source_path,
                    Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
                );
                return Err(RemoteFsError::Other {
                    message: format!("failed to rename remote path: {error}"),
                });
            }
            return Ok(());
        }
        return Err(RemoteFsError::Other {
            message: format!(
                "rename target already exists: {}",
                path_to_string(&target_path)
            ),
        });
    }

    connected
        .sftp
        .rename(
            source_path,
            &target_path,
            Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
        )
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to rename remote path: {error}"),
        })
}

pub(crate) fn update_remote_permissions_blocking(
    request: UpdateRemotePermissionsRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
) -> Result<(), RemoteFsError> {
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_update_permissions(request);
    }
    let connection = request.connection.clone();
    let mut used_connection = None;
    let result = update_remote_permissions_inner(request, pool, known_hosts, &mut used_connection);
    if let Err(ref error) = result {
        if let (Some(pool), Some(used)) = (pool, used_connection.as_ref()) {
            if is_connection_error(error) {
                pool.invalidate_if_same(&connection, used);
            }
        }
    }
    result
}

fn update_remote_permissions_inner(
    request: UpdateRemotePermissionsRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    used_connection: &mut Option<Arc<std::sync::Mutex<crate::models::ConnectedSftp>>>,
) -> Result<(), RemoteFsError> {
    if request.permissions > 0o7777 {
        return Err(RemoteFsError::Other {
            message: format!(
                "invalid remote permissions mode: {:o} (must be within 0000..=7777)",
                request.permissions
            ),
        });
    }
    let connected = connect_sftp(&request.connection, pool, known_hosts)?;
    *used_connection = Some(connected.clone());
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = std::path::Path::new(&request.path);
    // Only send the permission bits: a full FileStat would make the server
    // apply size/uid/gid/atime/mtime as well (truncate fails on directories
    // and chown/utimes fail for non-owners).
    connected
        .sftp
        .setstat(
            path,
            FileStat {
                size: None,
                uid: None,
                gid: None,
                perm: Some(request.permissions),
                atime: None,
                mtime: None,
            },
        )
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to update remote permissions: {error}"),
        })
}

pub(crate) fn delete_remote_path_blocking(
    app: AppHandle,
    request: DeleteRemotePathRequest,
    cancel_flag: Arc<AtomicBool>,
    _pool: Option<&SftpPool>,
) -> Result<(), RemoteFsError> {
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_delete_paths(request, cancel_flag);
    }
    let known_hosts = crate::known_hosts::known_hosts_path(&app)
        .map_err(|message| RemoteFsError::Other { message })?;
    // Delete uses a dedicated connection (`pool: None`), so a timeout or error
    // here must not evict an unrelated healthy browsing session from `pool`.
    delete_remote_path_inner(app, request, cancel_flag, Some(&known_hosts))
}

fn connect_dedicated_sftp_cancellable(
    connection: &RemoteConnectionRequest,
    known_hosts: Option<&Path>,
    cancel_flag: &AtomicBool,
    cancelled_message: &str,
) -> Result<Arc<std::sync::Mutex<crate::models::ConnectedSftp>>, RemoteFsError> {
    let result = connect_sftp_with_abort(connection, None, known_hosts, Some(cancel_flag));
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return Err(RemoteFsError::Other {
            message: cancelled_message.to_string(),
        });
    }
    result
}

fn delete_remote_path_inner(
    app: AppHandle,
    request: DeleteRemotePathRequest,
    cancel_flag: Arc<AtomicBool>,
    known_hosts: Option<&Path>,
) -> Result<(), RemoteFsError> {
    let validated_paths = request
        .paths
        .iter()
        .map(|path| validate_remote_path(path, false))
        .collect::<Result<Vec<_>, _>>()?;
    // Deletes hold the connection for the whole (potentially long) recursive
    // walk, so they must not share the pooled connection: passing `pool: None`
    // opens a dedicated connection that is closed on drop, keeping the pooled
    // connection free for other operations on this host while the delete runs.
    // All paths in the batch are deleted over this one connection.
    let connected = connect_dedicated_sftp_cancellable(
        &request.connection,
        known_hosts,
        &cancel_flag,
        "delete cancelled",
    )?;
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // A recursive delete can stall on a slow or large directory for much
    // longer than the 15s session timeout, so the transfer timeout guard
    // (120s per socket read) applies here just as it does to uploads/copies.
    let _transfer_timeout = TransferTimeoutGuard::new(&connected.session);
    // The tree is deleted in a single pass without a pre-count walk; the total
    // starts with the requested root paths and grows as directory children are
    // discovered, so progress reports "removed N of M discovered so far".
    let mut progress = DeleteProgressTracker::new(
        app,
        request.operation_id.clone(),
        cancel_flag,
        validated_paths.len() as u64,
    );
    progress
        .emit()
        .map_err(|message| RemoteFsError::Other { message })?;
    for path in &validated_paths {
        progress
            .ensure_not_cancelled()
            .map_err(|message| RemoteFsError::Other { message })?;
        delete_remote_path_recursive(&connected.sftp, Path::new(path), None, &mut progress, 0)?;
    }
    progress
        .set_current_path(None)
        .map_err(|message| RemoteFsError::Other { message })?;
    Ok(())
}

pub(crate) fn copy_remote_path_blocking_with_orphans(
    request: CopyRemotePathRequest,
    cancel_flag: Arc<AtomicBool>,
    _pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    orphans: &SftpOrphanContext,
) -> Result<(), RemoteFsError> {
    copy_remote_path_inner(request, cancel_flag, known_hosts, orphans)
}

fn copy_remote_path_inner(
    request: CopyRemotePathRequest,
    cancel_flag: Arc<AtomicBool>,
    known_hosts: Option<&Path>,
    orphans: &SftpOrphanContext,
) -> Result<(), RemoteFsError> {
    let mut metrics = TransferBatchMetrics::new("remote_copy", request.operation_id.clone());
    // Same-host copies hold the connection for the whole (potentially long)
    // recursive walk, so they must not share the pooled connection: passing
    // `pool: None` opens a dedicated connection that is closed on drop, keeping
    // the pooled connection free for other operations on this host while the
    // copy runs.
    let connected = connect_dedicated_sftp_cancellable(
        &request.connection,
        known_hosts,
        &cancel_flag,
        "remote copy cancelled",
    )?;
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _transfer_timeout = TransferTimeoutGuard::new(&connected.session);
    metrics.start_phase(TransferPhase::Scan);
    let source_path = Path::new(&request.source_path);
    let destination_directory = Path::new(&request.destination_directory);
    ensure_remote_directory(&connected.sftp, destination_directory)?;
    let destination_directory =
        connected
            .sftp
            .realpath(destination_directory)
            .map_err(|error| RemoteFsError::Other {
                message: format!("failed to resolve remote copy directory: {error}"),
            })?;

    let source_name = source_path
        .file_name()
        .ok_or_else(|| RemoteFsError::Other {
            message: "source path has no file name".to_string(),
        })?
        .to_string_lossy()
        .to_string();
    let destination_path =
        unique_remote_destination(&connected.sftp, &destination_directory, &source_name)?;

    let source_stat = connected
        .sftp
        .lstat(source_path)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to stat remote source: {error}"),
        })?;
    let canonical_source = canonical_remote_entry(&connected.sftp, source_path)?;
    if kind_from_permissions(source_stat.perm) == RemoteFileKind::Directory
        && destination_path.starts_with(&canonical_source)
    {
        return Err(RemoteFsError::Other {
            message: "cannot paste a directory into itself".to_string(),
        });
    }
    let mut scan_stats = RemoteCopyScanStats::default();
    metrics.start_phase(TransferPhase::Transfer);
    let mut transfer_buffer = new_transfer_buffer();
    let result = if kind_from_permissions(source_stat.perm) == RemoteFileKind::Directory {
        stage_remote_tree(&connected.sftp, &destination_path, orphans, |payload| {
            let mut deferred_dir_perms = Vec::new();
            let tree_orphans = SftpOrphanContext::none();
            let mut known_remote_directories = RemoteDirectoryCache::new(
                payload
                    .parent()
                    .expect("remote staging payload has a parent"),
            );
            copy_remote_entry_to_path(
                &connected.sftp,
                source_path,
                payload,
                source_stat,
                0,
                &cancel_flag,
                &mut scan_stats,
                &mut transfer_buffer,
                &mut deferred_dir_perms,
                &mut known_remote_directories,
                &tree_orphans,
            )?;
            if cancel_flag.load(AtomicOrdering::SeqCst) {
                return Err(RemoteFsError::Other {
                    message: "remote copy cancelled".to_string(),
                });
            }
            apply_deferred_directory_metadata(&connected.sftp, &deferred_dir_perms);
            finalize_remote_copy_staging(
                &connected.sftp,
                payload,
                &destination_path,
                false,
                false,
                orphans,
            )
            .map(|_| ())
        })
    } else {
        let mut deferred_dir_perms = Vec::new();
        let mut known_remote_directories = RemoteDirectoryCache::new(&destination_directory);
        copy_remote_entry_to_path(
            &connected.sftp,
            source_path,
            &destination_path,
            source_stat,
            0,
            &cancel_flag,
            &mut scan_stats,
            &mut transfer_buffer,
            &mut deferred_dir_perms,
            &mut known_remote_directories,
            orphans,
        )
    };
    metrics.set_inventory(scan_stats.total_bytes, scan_stats.total_files);
    result?;
    metrics.start_phase(TransferPhase::Finalize);
    metrics.finish("completed");
    Ok(())
}

pub(crate) fn upload_local_paths_blocking_with_orphans(
    app: AppHandle,
    request: UploadLocalPathsRequest,
    cancel_flag: Arc<AtomicBool>,
    _pool: Option<&SftpPool>,
    orphans: &SftpOrphanContext,
) -> Result<TransferBatchResult, RemoteFsError> {
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_upload_local_paths(app, request, cancel_flag);
    }
    let known_hosts = crate::known_hosts::known_hosts_path(&app)
        .map_err(|message| RemoteFsError::Other { message })?;
    // Upload uses a dedicated connection (`pool: None`), so a transfer error or
    // timeout must not evict an unrelated healthy browsing session from `pool`.
    upload_local_paths_inner_with_orphans(app, request, cancel_flag, Some(&known_hosts), orphans)
}

#[cfg_attr(not(test), allow(dead_code))]
fn upload_local_paths_inner<E: TransferEventEmitter>(
    emitter: E,
    request: UploadLocalPathsRequest,
    cancel_flag: Arc<AtomicBool>,
    known_hosts: Option<&Path>,
) -> Result<TransferBatchResult, RemoteFsError> {
    upload_local_paths_inner_with_orphans(
        emitter,
        request,
        cancel_flag,
        known_hosts,
        &SftpOrphanContext::none(),
    )
}

fn upload_local_paths_inner_with_orphans<E: TransferEventEmitter>(
    emitter: E,
    request: UploadLocalPathsRequest,
    cancel_flag: Arc<AtomicBool>,
    known_hosts: Option<&Path>,
    orphans: &SftpOrphanContext,
) -> Result<TransferBatchResult, RemoteFsError> {
    if request.local_paths.is_empty() {
        return Err(RemoteFsError::Other {
            message: "no local files were provided for upload".to_string(),
        });
    }

    let mut metrics = TransferBatchMetrics::new("upload", request.operation_id.clone());

    // Uploads hold the connection for the whole transfer, so they must not
    // share the pooled connection: passing `pool: None` opens a dedicated
    // connection that is closed on drop, keeping the pooled connection free
    // for other operations on this host while the transfer runs.
    let connected = connect_dedicated_sftp_cancellable(
        &request.connection,
        known_hosts,
        &cancel_flag,
        "upload cancelled",
    )?;
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _transfer_timeout = TransferTimeoutGuard::new(&connected.session);
    metrics.start_phase(TransferPhase::Scan);
    let destination_directory = Path::new(&request.destination_directory);
    ensure_remote_directory(&connected.sftp, destination_directory)?;
    if !request.conflict_policies.is_empty()
        && request.conflict_policies.len() != request.local_paths.len()
    {
        return Err(RemoteFsError::Other {
            message: "upload conflict policy count does not match local paths".to_string(),
        });
    }

    let mut existing_names = remote_entry_names(&connected.sftp, destination_directory)?;
    let mut planned_names = existing_names.clone();
    let mut scan_stats = UploadScanStats::default();
    let mut pre_resolved: Vec<Option<TransferItemResult>> = vec![None; request.local_paths.len()];
    for (index, local_path_str) in request.local_paths.iter().enumerate() {
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(RemoteFsError::Other {
                message: "upload cancelled".to_string(),
            });
        }
        let local_path = Path::new(local_path_str);
        let source_path = path_to_string(local_path);
        let conflict_policy = request
            .conflict_policies
            .get(index)
            .copied()
            .unwrap_or(UploadConflictPolicy::Fail);
        let Some(base_name) = local_path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
        else {
            pre_resolved[index] = Some(TransferItemResult {
                source_path,
                destination_path: None,
                status: TransferItemStatus::Failed,
                error: Some(format!(
                    "invalid local upload path: {}",
                    local_path.display()
                )),
                warnings: Vec::new(),
            });
            continue;
        };
        match resolve_upload_target_name(&planned_names, &base_name, conflict_policy) {
            Ok(None) => {
                pre_resolved[index] = Some(TransferItemResult {
                    source_path,
                    destination_path: None,
                    status: TransferItemStatus::Skipped,
                    error: None,
                    warnings: Vec::new(),
                });
                continue;
            }
            Err(error) => {
                pre_resolved[index] = Some(TransferItemResult {
                    source_path,
                    destination_path: None,
                    status: TransferItemStatus::Failed,
                    error: Some(remote_fs_error_message(&error)),
                    warnings: Vec::new(),
                });
                continue;
            }
            Ok(Some(resolved_name)) => match scan_local_upload_path(local_path, &cancel_flag) {
                Ok(stats) => {
                    planned_names.insert(resolved_name);
                    scan_stats.combine(stats);
                }
                Err(error) => {
                    if cancel_flag.load(AtomicOrdering::SeqCst) {
                        return Err(RemoteFsError::Other {
                            message: "upload cancelled".to_string(),
                        });
                    }
                    pre_resolved[index] = Some(TransferItemResult {
                        source_path,
                        destination_path: None,
                        status: TransferItemStatus::Failed,
                        error: Some(remote_fs_error_message(&error)),
                        warnings: Vec::new(),
                    });
                }
            },
        }
    }

    let mut progress = UploadProgressTracker::new(
        emitter,
        request.operation_id.clone(),
        cancel_flag,
        scan_stats,
    );
    progress
        .emit()
        .map_err(|message| RemoteFsError::Other { message })?;
    metrics.set_inventory(scan_stats.total_bytes, scan_stats.total_files);
    metrics.start_phase(TransferPhase::Transfer);
    let mut transfer_buffer = new_transfer_buffer();
    let mut known_remote_directories = RemoteDirectoryCache::new(destination_directory);

    // A failing entry must not abort the rest of the batch: every entry is
    // attempted and the failures are reported together at the end. Explicit
    // cancellation still stops the batch right away.
    let mut items: Vec<TransferItemResult> = Vec::new();
    let mut cancel_message: Option<String> = None;
    for (index, local_path) in request.local_paths.iter().enumerate() {
        if let Err(message) = progress.ensure_not_cancelled() {
            cancel_message = Some(message);
            break;
        }
        if let Some(resolved) = pre_resolved[index].take() {
            items.push(resolved);
            continue;
        }
        progress
            .set_phase(TransferProgressPhase::Transferring)
            .map_err(|message| RemoteFsError::Other { message })?;
        let local_path = Path::new(local_path);
        let conflict_policy = request
            .conflict_policies
            .get(index)
            .copied()
            .unwrap_or(UploadConflictPolicy::Fail);
        let source_path = path_to_string(local_path);
        let mut item_warnings = Vec::new();
        match upload_single_local_path(
            &connected.sftp,
            local_path,
            destination_directory,
            conflict_policy,
            &mut existing_names,
            &mut known_remote_directories,
            &mut progress,
            &mut transfer_buffer,
            orphans,
            &mut item_warnings,
        ) {
            Ok(Some(destination_path)) => items.push(TransferItemResult {
                source_path,
                destination_path: Some(path_to_string(&destination_path)),
                status: TransferItemStatus::Completed,
                error: None,
                warnings: item_warnings,
            }),
            Ok(None) => items.push(TransferItemResult {
                source_path,
                destination_path: None,
                status: TransferItemStatus::Skipped,
                error: None,
                warnings: Vec::new(),
            }),
            Err(error) => {
                if let Err(message) = progress.ensure_not_cancelled() {
                    cancel_message = Some(message);
                    break;
                }
                items.push(TransferItemResult {
                    source_path,
                    destination_path: None,
                    status: TransferItemStatus::Failed,
                    error: Some(remote_fs_error_message(&error)),
                    warnings: item_warnings,
                });
            }
        }
    }

    metrics.start_phase(TransferPhase::Finalize);
    if let Some(message) = cancel_message {
        progress
            .set_current_path(None)
            .map_err(|error| RemoteFsError::Other { message: error })?;
        return Err(RemoteFsError::Other { message });
    }
    progress
        .set_phase(TransferProgressPhase::Finalizing)
        .map_err(|message| RemoteFsError::Other { message })?;
    progress
        .set_current_path(None)
        .map_err(|message| RemoteFsError::Other { message })?;

    let batch = TransferBatchResult { items };
    metrics.finish(transfer_batch_status(&batch));
    Ok(batch)
}

#[allow(clippy::too_many_arguments)]
fn upload_single_local_path<E: TransferEventEmitter>(
    sftp: &Sftp,
    local_path: &Path,
    destination_directory: &Path,
    conflict_policy: UploadConflictPolicy,
    existing_names: &mut HashSet<String>,
    known_remote_directories: &mut RemoteDirectoryCache,
    progress: &mut UploadProgressTracker<E>,
    transfer_buffer: &mut [u8],
    orphans: &SftpOrphanContext,
    warnings: &mut Vec<String>,
) -> Result<Option<PathBuf>, RemoteFsError> {
    let file_name = local_path
        .file_name()
        .ok_or_else(|| RemoteFsError::Other {
            message: format!("invalid local path: {}", local_path.display()),
        })?
        .to_string_lossy()
        .to_string();
    let destination_name =
        match resolve_upload_target_name(existing_names, &file_name, conflict_policy)? {
            Some(name) => name,
            None => return Ok(None),
        };
    let destination_path = remote_join(destination_directory, &destination_name);

    if matches!(
        conflict_policy,
        UploadConflictPolicy::Fail | UploadConflictPolicy::Replace
    ) && fs::symlink_metadata(local_path).is_ok_and(|metadata| metadata.is_dir())
    {
        let allow_overwrite = conflict_policy == UploadConflictPolicy::Replace;
        let replace_warning = stage_remote_tree(sftp, &destination_path, orphans, |payload| {
            let mut staging_directories = RemoteDirectoryCache::new(
                payload
                    .parent()
                    .expect("remote staging payload has a parent"),
            );
            let tree_orphans = SftpOrphanContext::none();
            upload_local_entry_to_path(
                sftp,
                local_path,
                payload,
                UploadConflictPolicy::Fail,
                &mut staging_directories,
                progress,
                transfer_buffer,
                true,
                &tree_orphans,
                warnings,
            )?;
            progress
                .ensure_not_cancelled()
                .map_err(|message| RemoteFsError::Other { message })?;
            progress
                .set_phase(TransferProgressPhase::Finalizing)
                .map_err(|message| RemoteFsError::Other { message })?;
            finalize_remote_copy_staging(
                sftp,
                payload,
                &destination_path,
                allow_overwrite,
                allow_overwrite,
                orphans,
            )
        })?;
        if let Some(warning) = replace_warning {
            warnings.push(warning);
        }
        known_remote_directories.forget_tree(&destination_path);
    } else {
        upload_local_entry_to_path(
            sftp,
            local_path,
            &destination_path,
            conflict_policy,
            known_remote_directories,
            progress,
            transfer_buffer,
            false,
            orphans,
            warnings,
        )?;
    }
    existing_names.insert(destination_name);
    Ok(Some(destination_path))
}

pub(crate) fn download_remote_paths_blocking(
    app: AppHandle,
    request: DownloadRemotePathsRequest,
    cancel_flag: Arc<AtomicBool>,
    _pool: Option<&SftpPool>,
) -> Result<TransferBatchResult, RemoteFsError> {
    let known_hosts = crate::known_hosts::known_hosts_path(&app)
        .map_err(|message| RemoteFsError::Other { message })?;
    if request.connection.remote_helper_mode == crate::models::RemoteHelperMode::Enabled
        && request.remote_paths.len() == 1
    {
        if let Some(result) =
            try_helper_zstd_download(app.clone(), &request, &known_hosts, cancel_flag.clone())
        {
            return result;
        }
    }
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_download_remote_paths(app, request, cancel_flag);
    }
    // Download uses a dedicated connection (`pool: None`), so a transfer error
    // or timeout must not evict an unrelated healthy browsing session from `pool`.
    download_remote_paths_inner(app, request, cancel_flag, Some(&known_hosts))
}

fn try_helper_zstd_download<E: TransferEventEmitter>(
    emitter: E,
    request: &DownloadRemotePathsRequest,
    known_hosts: &Path,
    cancel_flag: Arc<AtomicBool>,
) -> Option<Result<TransferBatchResult, RemoteFsError>> {
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return Some(Err(RemoteFsError::Other {
            message: "download cancelled".to_string(),
        }));
    }
    if !request.conflict_policies.is_empty()
        && request.conflict_policies.len() != request.remote_paths.len()
    {
        return Some(Err(RemoteFsError::Other {
            message: "download conflict policy count does not match remote paths".to_string(),
        }));
    }
    if request.save_destination.is_some()
        && (!request.remote_paths[0].starts_with('/') || !request.conflict_policies.is_empty())
    {
        return Some(Err(RemoteFsError::Other {
            message: "save as requires one absolute remote file path".into(),
        }));
    }

    let client = crate::remote_helper::RemoteHelperManager::global()
        .ensure_connected(&request.connection, known_hosts, None, false)
        .ok()?;
    let remote_path_str = &request.remote_paths[0];
    let stat = client
        .fs_stat(remote_path_str, request.save_destination.is_some())
        .ok()?;
    // Only accelerate regular files; directories/symlinks fall back to standard SFTP.
    if !stat.exists || stat.kind.as_deref() != Some("file") {
        return None;
    }

    let total_bytes = stat.size.unwrap_or(0);
    let mut progress = DownloadProgressTracker::new(
        emitter,
        request.operation_id.clone(),
        cancel_flag.clone(),
        DownloadScanStats {
            total_bytes,
            total_files: 1,
            total_steps: 1,
        },
    );
    let _ = progress.set_current_path(Some(remote_path_str.clone()));

    if let Some(approved) = request.save_destination.as_ref() {
        let dest_str = path_to_string(Path::new(&approved.path));
        let outcome = (|| -> Result<(), RemoteFsError> {
            let mut staging = approved
                .create_staging_file()
                .map_err(|message| RemoteFsError::Other { message })?;
            client
                .download_file_zstd(
                    remote_path_str,
                    staging.as_file_mut(),
                    &cancel_flag,
                    &mut |chunk| {
                        let _ = progress.advance_bytes(chunk);
                    },
                )
                .map_err(|message| RemoteFsError::Other { message })?;
            if cancel_flag.load(AtomicOrdering::SeqCst) {
                return Err(RemoteFsError::Other {
                    message: "download cancelled".to_string(),
                });
            }
            staging
                .persist()
                .map_err(|message| RemoteFsError::Other { message })
        })();
        let _ = progress.finish_step();
        let _ = progress.set_current_path(None);
        return Some(Ok(TransferBatchResult {
            items: vec![match outcome {
                Ok(()) => TransferItemResult {
                    source_path: remote_path_str.clone(),
                    destination_path: Some(dest_str),
                    status: TransferItemStatus::Completed,
                    error: None,
                    warnings: Vec::new(),
                },
                Err(error) => TransferItemResult {
                    source_path: remote_path_str.clone(),
                    destination_path: Some(dest_str),
                    status: TransferItemStatus::Failed,
                    error: Some(remote_fs_error_message(&error)),
                    warnings: Vec::new(),
                },
            }],
        }));
    }

    let file_name = Path::new(remote_path_str)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|name| crate::system_ssh::sftp::is_safe_sftp_entry_name(name))?;
    let dest_dir = Path::new(&request.destination_directory);
    if fs::create_dir_all(dest_dir).is_err() {
        return None;
    }
    let local_target = dest_dir.join(file_name);
    let policy = request.conflict_policies.first().copied();
    if local_target.exists() {
        match policy {
            None => {
                // Preserve default SFTP auto-rename / no-clobber semantics when no
                // explicit conflict policy was supplied by the caller.
                return None;
            }
            Some(UploadConflictPolicy::Skip) => {
                let _ = progress.finish_step();
                let _ = progress.set_current_path(None);
                return Some(Ok(TransferBatchResult {
                    items: vec![TransferItemResult {
                        source_path: remote_path_str.clone(),
                        destination_path: Some(path_to_string(&local_target)),
                        status: TransferItemStatus::Skipped,
                        error: None,
                        warnings: Vec::new(),
                    }],
                }));
            }
            Some(UploadConflictPolicy::Fail) => {
                let _ = progress.finish_step();
                let _ = progress.set_current_path(None);
                return Some(Ok(TransferBatchResult {
                    items: vec![TransferItemResult {
                        source_path: remote_path_str.clone(),
                        destination_path: Some(path_to_string(&local_target)),
                        status: TransferItemStatus::Failed,
                        error: Some(format!(
                            "local path already exists: {}",
                            path_to_string(&local_target)
                        )),
                        warnings: Vec::new(),
                    }],
                }));
            }
            Some(UploadConflictPolicy::Replace | UploadConflictPolicy::Overwrite) => {}
        }
    }

    let tmp_path = dest_dir.join(format!(
        ".{file_name}.shellspan-dl.{}",
        uuid::Uuid::new_v4().simple()
    ));
    let outcome = (|| -> Result<(), RemoteFsError> {
        let mut tmp_file = fs::File::create(&tmp_path).map_err(|error| RemoteFsError::Other {
            message: format!("failed to create local staging file: {error}"),
        })?;
        client
            .download_file_zstd(remote_path_str, &mut tmp_file, &cancel_flag, &mut |chunk| {
                let _ = progress.advance_bytes(chunk);
            })
            .map_err(|message| RemoteFsError::Other { message })?;
        drop(tmp_file);
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(RemoteFsError::Other {
                message: "download cancelled".to_string(),
            });
        }
        fs::rename(&tmp_path, &local_target).map_err(|error| RemoteFsError::Other {
            message: format!("failed to publish downloaded file: {error}"),
        })
    })();
    if outcome.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    let _ = progress.finish_step();
    let _ = progress.set_current_path(None);
    Some(Ok(TransferBatchResult {
        items: vec![match outcome {
            Ok(()) => TransferItemResult {
                source_path: remote_path_str.clone(),
                destination_path: Some(path_to_string(&local_target)),
                status: TransferItemStatus::Completed,
                error: None,
                warnings: Vec::new(),
            },
            Err(error) => TransferItemResult {
                source_path: remote_path_str.clone(),
                destination_path: Some(path_to_string(&local_target)),
                status: TransferItemStatus::Failed,
                error: Some(remote_fs_error_message(&error)),
                warnings: Vec::new(),
            },
        }],
    }))
}

fn download_remote_paths_inner<E: TransferEventEmitter>(
    emitter: E,
    request: DownloadRemotePathsRequest,
    cancel_flag: Arc<AtomicBool>,
    known_hosts: Option<&Path>,
) -> Result<TransferBatchResult, RemoteFsError> {
    if request.remote_paths.is_empty() {
        return Err(RemoteFsError::Other {
            message: "no remote paths were provided for download".to_string(),
        });
    }
    if !request.conflict_policies.is_empty()
        && request.conflict_policies.len() != request.remote_paths.len()
    {
        return Err(RemoteFsError::Other {
            message: "download conflict policy count does not match remote paths".to_string(),
        });
    }
    if request.save_destination.is_some()
        && (request.remote_paths.len() != 1
            || !request.remote_paths[0].starts_with('/')
            || !request.conflict_policies.is_empty())
    {
        return Err(RemoteFsError::Other {
            message: "save as requires one absolute remote file path".into(),
        });
    }

    let mut metrics = TransferBatchMetrics::new("download", request.operation_id.clone());

    // Downloads hold the connection for the whole transfer, so they must not
    // share the pooled connection: passing `pool: None` opens a dedicated
    // connection that is closed on drop, keeping the pooled connection free
    // for other operations on this host while the transfer runs.
    let connected = connect_dedicated_sftp_cancellable(
        &request.connection,
        known_hosts,
        &cancel_flag,
        "download cancelled",
    )?;
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _transfer_timeout = TransferTimeoutGuard::new(&connected.session);
    metrics.start_phase(TransferPhase::Scan);
    let destination_directory = Path::new(&request.destination_directory);
    if request.save_destination.is_none() {
        fs::create_dir_all(destination_directory).map_err(|error| RemoteFsError::Other {
            message: format!("failed to create destination directory: {error}"),
        })?;
    }

    // Emit an initial event so the UI shows activity during the scan phase.
    let mut scanning_progress = DownloadProgressTracker::new(
        emitter.clone(),
        request.operation_id.clone(),
        cancel_flag.clone(),
        DownloadScanStats::default(),
    );
    scanning_progress
        .set_current_path(Some("scanning...".to_string()))
        .map_err(|message| RemoteFsError::Other { message })?;

    // The initial listing avoids obvious name conflicts. The no-clobber
    // publish step also checks names against the destination filesystem.
    let mut reserved_names = if request.save_destination.is_some() {
        HashSet::new()
    } else {
        local_entry_names(destination_directory)
    };
    let mut planned_download_names = reserved_names.clone();
    let mut scan_stats = DownloadScanStats::default();
    let mut planned_manifests: Vec<Option<RemoteTransferManifest>> =
        Vec::with_capacity(request.remote_paths.len());
    let mut pre_resolved: Vec<Option<TransferItemResult>> = vec![None; request.remote_paths.len()];
    for (index, remote_path) in request.remote_paths.iter().enumerate() {
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(RemoteFsError::Other {
                message: "download cancelled".to_string(),
            });
        }
        let policy = request.conflict_policies.get(index).copied();
        if request.save_destination.is_none() {
            if let Some(base_name) = Path::new(remote_path)
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
            {
                if existing_local_download_name_matches(&planned_download_names, &base_name) {
                    match policy {
                        Some(UploadConflictPolicy::Skip) => {
                            planned_manifests.push(None);
                            pre_resolved[index] = Some(TransferItemResult {
                                source_path: remote_path.clone(),
                                destination_path: None,
                                status: TransferItemStatus::Skipped,
                                error: None,
                                warnings: Vec::new(),
                            });
                            continue;
                        }
                        Some(UploadConflictPolicy::Fail) => {
                            planned_manifests.push(None);
                            pre_resolved[index] = Some(TransferItemResult {
                                source_path: remote_path.clone(),
                                destination_path: None,
                                status: TransferItemStatus::Failed,
                                error: Some(format!("local path already exists: {base_name}")),
                                warnings: Vec::new(),
                            });
                            continue;
                        }
                        _ => {}
                    }
                }
            }
        }
        let source_stat = if request.save_destination.is_some() {
            let stat = connected
                .sftp
                .stat(Path::new(remote_path))
                .map_err(|error| RemoteFsError::Other {
                    message: format!("failed to inspect remote file: {error}"),
                })?;
            if kind_from_permissions(stat.perm) != RemoteFileKind::File {
                return Err(RemoteFsError::Other {
                    message: "save as requires a regular remote file".into(),
                });
            }
            Some(stat)
        } else {
            None
        };
        match build_remote_transfer_manifest(
            &connected.sftp,
            Path::new(remote_path),
            source_stat,
            &cancel_flag,
            0,
            RemoteManifestPurpose::Download,
        ) {
            Ok(manifest) => {
                if request.save_destination.is_none() {
                    if let Some(base_name) = Path::new(remote_path)
                        .file_name()
                        .map(|name| name.to_string_lossy().to_string())
                    {
                        planned_download_names.insert(base_name);
                    }
                }
                scan_stats.combine(manifest.download_stats());
                planned_manifests.push(Some(manifest));
            }
            Err(error) => {
                if cancel_flag.load(AtomicOrdering::SeqCst) || request.save_destination.is_some() {
                    return Err(error);
                }
                planned_manifests.push(None);
                pre_resolved[index] = Some(TransferItemResult {
                    source_path: remote_path.clone(),
                    destination_path: None,
                    status: TransferItemStatus::Failed,
                    error: Some(remote_fs_error_message(&error)),
                    warnings: Vec::new(),
                });
            }
        }
    }

    let mut progress = DownloadProgressTracker::new(
        emitter,
        request.operation_id.clone(),
        cancel_flag,
        scan_stats,
    );
    progress
        .emit()
        .map_err(|message| RemoteFsError::Other { message })?;

    metrics.set_inventory(scan_stats.total_bytes, scan_stats.total_files);
    metrics.start_phase(TransferPhase::Transfer);
    let mut transfer_buffer = new_transfer_buffer();
    let mut items: Vec<TransferItemResult> = Vec::new();
    let mut cancel_message: Option<String> = None;
    for (index, maybe_manifest) in planned_manifests.into_iter().enumerate() {
        if let Err(message) = progress.ensure_not_cancelled() {
            cancel_message = Some(message);
            break;
        }
        if let Some(resolved) = pre_resolved[index].take() {
            items.push(resolved);
            continue;
        }
        let Some(manifest) = maybe_manifest else {
            continue;
        };
        progress
            .set_phase(TransferProgressPhase::Transferring)
            .map_err(|message| RemoteFsError::Other { message })?;
        let remote_path = manifest.source_path.as_path();
        let source_path = path_to_string(remote_path);
        let download_result = (|| {
            if let Some(destination) = &request.save_destination {
                save_remote_file_to_path(
                    &connected.sftp,
                    remote_path,
                    destination,
                    &mut progress,
                    &mut transfer_buffer,
                )?;
                return Ok(Some(destination.path.clone()));
            }
            download_remote_entry(
                &connected.sftp,
                &manifest,
                destination_directory,
                request.conflict_policies.get(index).copied(),
                &mut reserved_names,
                &mut progress,
                &mut transfer_buffer,
            )
        })();
        match download_result {
            Ok(Some(destination_path)) => items.push(TransferItemResult {
                source_path,
                destination_path: Some(destination_path),
                status: TransferItemStatus::Completed,
                error: None,
                warnings: Vec::new(),
            }),
            Ok(None) => items.push(TransferItemResult {
                source_path,
                destination_path: None,
                status: TransferItemStatus::Skipped,
                error: None,
                warnings: Vec::new(),
            }),
            Err(error) => {
                if let Err(message) = progress.ensure_not_cancelled() {
                    cancel_message = Some(message);
                    break;
                }
                items.push(TransferItemResult {
                    source_path,
                    destination_path: None,
                    status: TransferItemStatus::Failed,
                    error: Some(remote_fs_error_message(&error)),
                    warnings: Vec::new(),
                });
            }
        }
    }

    metrics.start_phase(TransferPhase::Finalize);
    if let Some(message) = cancel_message {
        progress
            .set_current_path(None)
            .map_err(|error| RemoteFsError::Other { message: error })?;
        return Err(RemoteFsError::Other { message });
    }
    progress
        .set_phase(TransferProgressPhase::Finalizing)
        .map_err(|message| RemoteFsError::Other { message })?;
    progress
        .set_current_path(None)
        .map_err(|message| RemoteFsError::Other { message })?;

    let batch = TransferBatchResult { items };
    metrics.finish(transfer_batch_status(&batch));
    Ok(batch)
}

fn local_entry_names(directory: &Path) -> HashSet<String> {
    let mut names = HashSet::new();
    if let Ok(entries) = fs::read_dir(directory) {
        for entry in entries.flatten() {
            names.insert(entry.file_name().to_string_lossy().to_string());
        }
    }
    names
}

fn existing_local_download_name_matches(reserved_names: &HashSet<String>, candidate: &str) -> bool {
    if reserved_names.contains(candidate) {
        return true;
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        reserved_names
            .iter()
            .any(|name| name.eq_ignore_ascii_case(candidate))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        false
    }
}

fn unique_local_download_name(
    reserved_names: &HashSet<String>,
    base_name: &str,
) -> Result<String, RemoteFsError> {
    if !existing_local_download_name_matches(reserved_names, base_name) {
        return Ok(base_name.to_string());
    }

    let (stem, extension) = split_name(base_name);
    for index in 1..1000 {
        let suffix = if index == 1 {
            " copy".to_string()
        } else {
            format!(" copy {index}")
        };
        let candidate = match extension.as_deref() {
            Some(extension) => format!("{stem}{suffix}.{extension}"),
            None => format!("{stem}{suffix}"),
        };
        if !existing_local_download_name_matches(reserved_names, &candidate) {
            return Ok(candidate);
        }
    }

    Err(RemoteFsError::Other {
        message: format!("failed to find an available download name for {base_name}"),
    })
}

// Mirrors resolve_upload_target_name on the local side. `None` policy keeps
// the historical rename-to-unique behavior used by downloads that never show
// a conflict dialog; an explicit policy honors the user's choice instead.
fn resolve_local_download_name(
    reserved_names: &HashSet<String>,
    base_name: &str,
    policy: Option<UploadConflictPolicy>,
) -> Result<Option<String>, RemoteFsError> {
    match policy {
        None => unique_local_download_name(reserved_names, base_name).map(Some),
        Some(UploadConflictPolicy::Overwrite) | Some(UploadConflictPolicy::Replace) => {
            Ok(Some(base_name.to_string()))
        }
        Some(UploadConflictPolicy::Skip) => {
            if existing_local_download_name_matches(reserved_names, base_name) {
                Ok(None)
            } else {
                Ok(Some(base_name.to_string()))
            }
        }
        Some(UploadConflictPolicy::Fail) => {
            if existing_local_download_name_matches(reserved_names, base_name) {
                Err(RemoteFsError::Other {
                    message: format!("local path already exists: {base_name}"),
                })
            } else {
                Ok(Some(base_name.to_string()))
            }
        }
    }
}

struct RemoteTransferManifest {
    source_path: PathBuf,
    stat: FileStat,
    children: Vec<RemoteTransferManifest>,
}

impl RemoteTransferManifest {
    fn download_stats(&self) -> DownloadScanStats {
        let kind = kind_from_permissions(self.stat.perm);
        let mut stats = DownloadScanStats {
            total_bytes: if matches!(kind, RemoteFileKind::Directory | RemoteFileKind::Symlink) {
                0
            } else {
                self.stat.size.unwrap_or(0)
            },
            total_steps: 1,
            total_files: u64::from(kind != RemoteFileKind::Directory),
        };
        for child in &self.children {
            stats.combine(child.download_stats());
        }
        stats
    }

    fn remote_copy_stats(&self) -> RemoteCopyScanStats {
        let mut stats = RemoteCopyScanStats {
            total_bytes: if kind_from_permissions(self.stat.perm) == RemoteFileKind::File {
                self.stat.size.unwrap_or(0)
            } else {
                0
            },
            total_steps: 1,
            total_files: u64::from(
                kind_from_permissions(self.stat.perm) != RemoteFileKind::Directory,
            ),
        };
        for child in &self.children {
            stats.combine(child.remote_copy_stats());
        }
        stats
    }
}

trait RemoteTreeReader {
    fn lstat(&self, path: &Path) -> Result<FileStat, String>;
    fn readdir(&self, path: &Path) -> Result<Vec<(PathBuf, FileStat)>, String>;
}

impl RemoteTreeReader for Sftp {
    fn lstat(&self, path: &Path) -> Result<FileStat, String> {
        Sftp::lstat(self, path).map_err(|error| error.to_string())
    }

    fn readdir(&self, path: &Path) -> Result<Vec<(PathBuf, FileStat)>, String> {
        safe_readdir_entries(self, path).map_err(|error| remote_fs_error_message(&error))
    }
}

#[derive(Clone, Copy)]
enum RemoteManifestPurpose {
    Download,
    RemoteCopy,
}

impl RemoteManifestPurpose {
    fn cancellation_error(self) -> RemoteFsError {
        let message = match self {
            Self::Download => "download cancelled",
            Self::RemoteCopy => "remote copy cancelled",
        };
        RemoteFsError::Other {
            message: message.to_string(),
        }
    }

    fn inspect_error(self, error: impl std::fmt::Display) -> RemoteFsError {
        let message = match self {
            Self::Download => format!("failed to inspect remote path: {error}"),
            Self::RemoteCopy => format!("failed to inspect remote source: {error}"),
        };
        RemoteFsError::Other { message }
    }

    fn list_error(self, error: impl std::fmt::Display) -> RemoteFsError {
        let message = match self {
            Self::Download => format!("failed to list remote directory for download: {error}"),
            Self::RemoteCopy => format!("failed to list remote source directory: {error}"),
        };
        RemoteFsError::Other { message }
    }
}

/// Builds a stable transfer plan from one remote traversal. Every entry is
/// inspected once and every directory is listed once; transfer code consumes
/// the captured paths and metadata without traversing the remote tree again.
fn build_remote_transfer_manifest<R: RemoteTreeReader>(
    source: &R,
    source_path: &Path,
    known_stat: Option<FileStat>,
    cancel_flag: &Arc<AtomicBool>,
    depth: u32,
    purpose: RemoteManifestPurpose,
) -> Result<RemoteTransferManifest, RemoteFsError> {
    let mut total_entries = 0_usize;
    build_remote_transfer_manifest_bounded(
        source,
        source_path,
        known_stat,
        cancel_flag,
        depth,
        purpose,
        &mut total_entries,
        MAX_REMOTE_TRANSFER_MANIFEST_ENTRIES,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_remote_transfer_manifest_bounded<R: RemoteTreeReader>(
    source: &R,
    source_path: &Path,
    known_stat: Option<FileStat>,
    cancel_flag: &Arc<AtomicBool>,
    depth: u32,
    purpose: RemoteManifestPurpose,
    total_entries: &mut usize,
    max_entries: usize,
) -> Result<RemoteTransferManifest, RemoteFsError> {
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return Err(purpose.cancellation_error());
    }
    ensure_remote_recursion_depth(depth)?;
    if *total_entries >= max_entries {
        return Err(RemoteFsError::Other {
            message: format!(
                "remote transfer exceeds the maximum supported total entry count of {max_entries}"
            ),
        });
    }
    *total_entries += 1;

    let stat = match known_stat {
        Some(stat) => stat,
        None => source
            .lstat(source_path)
            .map_err(|error| purpose.inspect_error(error))?,
    };
    // Cancellation may arrive while lstat is blocked. Stop before the next
    // remote boundary rather than issuing a stale readdir request.
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return Err(purpose.cancellation_error());
    }
    let mut children = Vec::new();
    if kind_from_permissions(stat.perm) == RemoteFileKind::Directory {
        let entries = source
            .readdir(source_path)
            .map_err(|error| purpose.list_error(error))?;
        children.reserve(entries.len());
        for (child_path, child_stat) in entries {
            if should_skip_remote_child(&child_path) {
                continue;
            }
            // Reuse the FileStat returned by readdir to avoid N+1 lstat
            // round-trips; only fall back to lstat when the server omitted
            // file-type permission bits.
            let known_child_stat = child_stat.perm.is_some().then_some(child_stat);
            children.push(build_remote_transfer_manifest_bounded(
                source,
                &child_path,
                known_child_stat,
                cancel_flag,
                depth + 1,
                purpose,
                total_entries,
                max_entries,
            )?);
        }
    }

    Ok(RemoteTransferManifest {
        source_path: source_path.to_path_buf(),
        stat,
        children,
    })
}

fn local_download_name(path: &Path) -> Result<String, RemoteFsError> {
    let name = path.file_name().ok_or_else(|| RemoteFsError::Other {
        message: format!("invalid remote file name: {}", path.display()),
    })?;
    let name = name.to_string_lossy();
    #[cfg(windows)]
    if windows_open_file_name(&name) != name {
        return Err(RemoteFsError::Other {
            message: format!("invalid local download file name: {name}"),
        });
    }
    Ok(name.into_owned())
}

fn download_remote_entry<E: TransferEventEmitter>(
    sftp: &Sftp,
    manifest: &RemoteTransferManifest,
    destination_directory: &Path,
    policy: Option<UploadConflictPolicy>,
    reserved_names: &mut HashSet<String>,
    progress: &mut DownloadProgressTracker<E>,
    transfer_buffer: &mut [u8],
) -> Result<Option<String>, RemoteFsError> {
    let name = local_download_name(&manifest.source_path)?;
    let Some(mut destination_name) = resolve_local_download_name(reserved_names, &name, policy)?
    else {
        return Ok(None);
    };
    let staging = private_local_download_directory(destination_directory, ".shellspan-download-")?;
    let payload = staging.path().join("payload");
    download_remote_entry_to_path(sftp, manifest, &payload, progress, transfer_buffer)?;
    progress
        .ensure_not_cancelled()
        .map_err(|message| RemoteFsError::Other { message })?;
    progress
        .set_phase(TransferProgressPhase::Finalizing)
        .map_err(|message| RemoteFsError::Other { message })?;
    loop {
        progress
            .ensure_not_cancelled()
            .map_err(|message| RemoteFsError::Other { message })?;
        let destination = destination_directory.join(&destination_name);
        match policy {
            Some(UploadConflictPolicy::Replace) => replace_local_download(&payload, &destination)?,
            Some(UploadConflictPolicy::Overwrite) => {
                overwrite_local_download(&payload, &destination)
                    .map_err(local_download_commit_error)?
            }
            _ => match rename_local_download_noclobber(&payload, &destination) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    reserved_names.insert(destination_name);
                    let Some(next) = resolve_local_download_name(reserved_names, &name, policy)?
                    else {
                        return Ok(None);
                    };
                    destination_name = next;
                    continue;
                }
                Err(error) => return Err(local_download_commit_error(error)),
            },
        }
        reserved_names.insert(destination_name);
        return Ok(Some(path_to_string(&destination)));
    }
}

fn local_download_commit_error(error: io::Error) -> RemoteFsError {
    RemoteFsError::Other {
        message: format!("failed to publish local download: {error}"),
    }
}

fn private_local_download_directory(
    parent: &Path,
    prefix: &str,
) -> Result<tempfile::TempDir, RemoteFsError> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder
        .tempdir_in(parent)
        .map_err(local_download_commit_error)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn rename_local_download_noclobber(source: &Path, destination: &Path) -> io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let source = CString::new(source.as_os_str().as_bytes())?;
    let destination = CString::new(destination.as_os_str().as_bytes())?;
    // SAFETY: both paths are valid NUL-terminated strings for the duration of the call.
    let result = unsafe {
        #[cfg(target_os = "macos")]
        {
            libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_EXCL)
        }
        #[cfg(target_os = "linux")]
        {
            libc::renameat2(
                libc::AT_FDCWD,
                source.as_ptr(),
                libc::AT_FDCWD,
                destination.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        }
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn rename_local_download_noclobber(source: &Path, destination: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let source: Vec<u16> = source.as_os_str().encode_wide().chain([0]).collect();
    let destination: Vec<u16> = destination.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: both buffers contain NUL-terminated paths and remain live during the call.
    if unsafe { MoveFileExW(source.as_ptr(), destination.as_ptr(), 0) } != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn rename_local_download_noclobber(source: &Path, destination: &Path) -> io::Result<()> {
    fs::hard_link(source, destination)?;
    fs::remove_file(source)
}

fn overwrite_local_download(source: &Path, destination: &Path) -> io::Result<()> {
    match rename_local_download_noclobber(source, destination) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
        result => return result,
    }
    let existing = fs::symlink_metadata(destination)?;
    if source.is_dir() && existing.is_dir() {
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            overwrite_local_download(&entry.path(), &destination.join(entry.file_name()))?;
        }
        return Ok(());
    }
    if source.is_dir() || !existing.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "cannot overwrite {} with a different file type",
                destination.display()
            ),
        ));
    }
    fs::set_permissions(source, existing.permissions())?;
    fs::rename(source, destination)
}

fn replace_local_download(source: &Path, destination: &Path) -> Result<(), RemoteFsError> {
    match rename_local_download_noclobber(source, destination) {
        Ok(()) => return Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
        Err(error) => return Err(local_download_commit_error(error)),
    }
    let backup_dir = private_local_download_directory(
        destination
            .parent()
            .expect("download destination has a parent"),
        ".shellspan-download-backup-",
    )?;
    let backup = backup_dir
        .path()
        .join(destination.file_name().expect("download has a file name"));
    rename_local_download_noclobber(destination, &backup).map_err(local_download_commit_error)?;
    if let Err(error) = rename_local_download_noclobber(source, destination) {
        if let Err(rollback) = rename_local_download_noclobber(&backup, destination) {
            let _ = backup_dir.keep();
            return Err(RemoteFsError::Other { message: format!(
                "failed to publish local download: {error}; previous target preserved at {}: {rollback}",
                backup.display(),
            ) });
        }
        return Err(local_download_commit_error(error));
    }
    if let Err(error) = trash::delete(&backup) {
        let _ = backup_dir.keep();
        warn!(
            "Download completed but failed to move backup {} to trash: {error}",
            backup.display()
        );
    }
    Ok(())
}

fn download_remote_entry_to_path<E: TransferEventEmitter>(
    sftp: &Sftp,
    manifest: &RemoteTransferManifest,
    local_path: &Path,
    progress: &mut DownloadProgressTracker<E>,
    transfer_buffer: &mut [u8],
) -> Result<(), RemoteFsError> {
    progress
        .ensure_not_cancelled()
        .map_err(|message| RemoteFsError::Other { message })?;
    let remote_path = manifest.source_path.as_path();

    match kind_from_permissions(manifest.stat.perm) {
        RemoteFileKind::Directory => {
            progress
                .set_current_path(Some(path_to_string(remote_path)))
                .map_err(|message| RemoteFsError::Other { message })?;
            fs::create_dir(local_path).map_err(|error| RemoteFsError::Other {
                message: format!("failed to create local directory: {error}"),
            })?;
            progress
                .finish_step()
                .map_err(|message| RemoteFsError::Other { message })?;
            for child in &manifest.children {
                progress
                    .ensure_not_cancelled()
                    .map_err(|message| RemoteFsError::Other { message })?;
                let child_name = local_download_name(&child.source_path)?;
                download_remote_entry_to_path(
                    sftp,
                    child,
                    &local_path.join(child_name),
                    progress,
                    transfer_buffer,
                )?;
            }
            Ok(())
        }
        RemoteFileKind::Symlink => {
            let stat = sftp
                .stat(remote_path)
                .map_err(|error| RemoteFsError::Other {
                    message: format!(
                        "failed to resolve download symlink {}: {error}",
                        remote_path.display()
                    ),
                })?;
            if kind_from_permissions(stat.perm) != RemoteFileKind::File {
                return Err(RemoteFsError::Other {
                    message: format!(
                        "download symlink does not point to a regular file: {}",
                        remote_path.display()
                    ),
                });
            }
            progress.add_total_bytes(stat.size.unwrap_or(0));
            download_remote_file(sftp, remote_path, local_path, progress, transfer_buffer)
        }
        _ => download_remote_file(sftp, remote_path, local_path, progress, transfer_buffer),
    }
}

fn download_remote_file<E: TransferEventEmitter>(
    sftp: &Sftp,
    remote_path: &Path,
    local_path: &Path,
    progress: &mut DownloadProgressTracker<E>,
    transfer_buffer: &mut [u8],
) -> Result<(), RemoteFsError> {
    progress
        .set_current_path(Some(path_to_string(remote_path)))
        .map_err(|message| RemoteFsError::Other { message })?;
    let mut remote_file = sftp
        .open(remote_path)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to open remote file: {error}"),
        })?;
    let mut local_file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(local_path)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to create local file: {error}"),
        })?;

    copy_remote_download_data(&mut remote_file, &mut local_file, progress, transfer_buffer)?;
    progress
        .finish_step()
        .map_err(|message| RemoteFsError::Other { message })
}

fn save_remote_file_to_path<E: TransferEventEmitter>(
    sftp: &Sftp,
    remote_path: &Path,
    destination: &crate::file_actions::SaveFileDestination,
    progress: &mut DownloadProgressTracker<E>,
    transfer_buffer: &mut [u8],
) -> Result<(), RemoteFsError> {
    progress
        .set_current_path(Some(path_to_string(remote_path)))
        .map_err(|message| RemoteFsError::Other { message })?;
    let mut remote_file = sftp
        .open(remote_path)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to open remote file: {error}"),
        })?;
    let mut staging = destination
        .create_staging_file()
        .map_err(|message| RemoteFsError::Other { message })?;
    copy_remote_download_data(
        &mut remote_file,
        staging.as_file_mut(),
        progress,
        transfer_buffer,
    )?;
    progress
        .ensure_not_cancelled()
        .map_err(|message| RemoteFsError::Other { message })?;
    staging
        .persist()
        .map_err(|message| RemoteFsError::Other { message })?;
    progress
        .finish_step()
        .map_err(|message| RemoteFsError::Other { message })
}

fn copy_remote_download_data<E: TransferEventEmitter>(
    remote_file: &mut ssh2::File,
    local_file: &mut fs::File,
    progress: &mut DownloadProgressTracker<E>,
    transfer_buffer: &mut [u8],
) -> Result<(), RemoteFsError> {
    loop {
        progress
            .ensure_not_cancelled()
            .map_err(|message| RemoteFsError::Other { message })?;
        let read = match transfer_chunk(remote_file, local_file, transfer_buffer) {
            Ok(read) => read,
            Err(TransferChunkError::Read(error)) => {
                return Err(RemoteFsError::Other {
                    message: format!("failed to read remote file: {error}"),
                });
            }
            Err(TransferChunkError::Write(error)) => {
                return Err(RemoteFsError::Other {
                    message: format!("failed to write local file: {error}"),
                });
            }
        };
        if read == 0 {
            break;
        }
        progress
            .advance_bytes(read as u64)
            .map_err(|message| RemoteFsError::Other { message })?;
    }
    local_file.flush().map_err(|error| RemoteFsError::Other {
        message: format!("failed to flush local file: {error}"),
    })
}

#[cfg(test)]
pub(crate) fn copy_remote_to_remote_blocking<E: TransferEventEmitter>(
    emitter: E,
    request: CopyRemoteToRemoteRequest,
    cancel_flag: Arc<AtomicBool>,
    // Copies run on dedicated connections (pool: None), so the pool is never
    // used here; the parameter is kept for a uniform *_blocking signature.
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
) -> Result<TransferBatchResult, RemoteFsError> {
    copy_remote_to_remote_blocking_with_orphans(
        emitter,
        request,
        cancel_flag,
        pool,
        known_hosts,
        &SftpOrphanContext::none(),
    )
}

pub(crate) fn copy_remote_to_remote_blocking_with_orphans<E: TransferEventEmitter>(
    emitter: E,
    request: CopyRemoteToRemoteRequest,
    cancel_flag: Arc<AtomicBool>,
    // Copies run on dedicated connections (pool: None), so the pool is never
    // used here; the parameter is kept for a uniform *_blocking signature.
    _pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    orphans: &SftpOrphanContext,
) -> Result<TransferBatchResult, RemoteFsError> {
    if request.source_paths.is_empty() {
        return Err(RemoteFsError::Other {
            message: "no remote paths were provided".to_string(),
        });
    }
    if !request.conflict_policies.is_empty()
        && request.conflict_policies.len() != request.source_paths.len()
    {
        return Err(RemoteFsError::Other {
            message: "conflict policy count does not match remote paths".to_string(),
        });
    }

    let mut metrics = TransferBatchMetrics::new("remote_copy", request.operation_id.clone());

    // Reuse a session only when the connection and credentials match. Separate
    // sessions can still share a host key, including when aliases are used.
    let result =
        if is_same_connection_target(&request.source_connection, &request.destination_connection) {
            // Keep the client-streaming fallback for now. ssh2 0.9.6 exposes
            // neither generic SFTP-extension discovery nor a copy-data request,
            // so this path preserves cancellation, progress, staged rename, and
            // resume guarantees instead of guessing at server capabilities.
            // Same-host copies hold the connection for the whole transfer, so they
            // must not share the pooled connection: passing `pool: None` opens a
            // dedicated connection that is closed on drop, keeping the pooled
            // connection free for other operations while the copy runs. The single
            // connection serves as both source and destination.
            let connected = connect_dedicated_sftp_cancellable(
                &request.source_connection,
                known_hosts,
                &cancel_flag,
                "remote copy cancelled",
            )?;
            let connected = connected
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let _transfer_timeout = TransferTimeoutGuard::new(&connected.session);
            metrics.start_phase(TransferPhase::Scan);
            copy_remote_to_remote_with_sftp(
                emitter,
                request,
                cancel_flag,
                &connected.sftp,
                &connected.sftp,
                true,
                &mut metrics,
                orphans,
            )
        } else {
            // Cross-host copies hold both connections for the whole transfer, so each
            // side gets a dedicated connection (see above) instead of a pooled one.
            let source = connect_dedicated_sftp_cancellable(
                &request.source_connection,
                known_hosts,
                &cancel_flag,
                "remote copy cancelled",
            )?;
            let destination = connect_dedicated_sftp_cancellable(
                &request.destination_connection,
                known_hosts,
                &cancel_flag,
                "remote copy cancelled",
            )?;
            // These dedicated connections are created above and never shared, so no
            // other code can hold their locks: no stable ordering is needed to avoid
            // the ABBA deadlock that pooled connections required. Lock source, then
            // destination.
            let source = source
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let destination = destination
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let _source_transfer_timeout = TransferTimeoutGuard::new(&source.session);
            let _destination_transfer_timeout = TransferTimeoutGuard::new(&destination.session);
            metrics.start_phase(TransferPhase::Scan);
            let same_server = matches!(
                (source.session.host_key(), destination.session.host_key()),
                (Some((source_key, _)), Some((destination_key, _))) if source_key == destination_key
            );
            copy_remote_to_remote_with_sftp(
                emitter,
                request,
                cancel_flag,
                &source.sftp,
                &destination.sftp,
                same_server,
                &mut metrics,
                orphans,
            )
        };
    metrics.finish(result.as_ref().map_or("failed", transfer_batch_status));
    result
}

struct RemoteCopyTask {
    index: usize,
    manifest: RemoteTransferManifest,
    destination_path: PathBuf,
    allow_overwrite: bool,
    replace_any: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteCopyDestinationAction {
    Skip,
    Fail,
    Copy {
        allow_overwrite: bool,
        replace_any: bool,
    },
}

fn remote_copy_destination_action(policy: UploadConflictPolicy) -> RemoteCopyDestinationAction {
    match policy {
        UploadConflictPolicy::Skip => RemoteCopyDestinationAction::Skip,
        UploadConflictPolicy::Fail => RemoteCopyDestinationAction::Fail,
        UploadConflictPolicy::Overwrite => RemoteCopyDestinationAction::Copy {
            allow_overwrite: true,
            replace_any: false,
        },
        UploadConflictPolicy::Replace => RemoteCopyDestinationAction::Copy {
            allow_overwrite: true,
            replace_any: true,
        },
    }
}

#[allow(clippy::too_many_arguments)]
fn copy_remote_to_remote_with_sftp<E: TransferEventEmitter>(
    emitter: E,
    request: CopyRemoteToRemoteRequest,
    cancel_flag: Arc<AtomicBool>,
    source: &Sftp,
    destination: &Sftp,
    same_server: bool,
    metrics: &mut TransferBatchMetrics,
    orphans: &SftpOrphanContext,
) -> Result<TransferBatchResult, RemoteFsError> {
    let destination_directory = Path::new(&request.destination_directory);
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return Err(RemoteManifestPurpose::RemoteCopy.cancellation_error());
    }
    ensure_remote_directory(destination, destination_directory)?;
    let destination_directory = destination
        .realpath(destination_directory)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to resolve remote copy directory: {error}"),
        })?;

    let mut tasks = Vec::new();
    let mut items = Vec::with_capacity(request.source_paths.len());
    let mut scan_stats = RemoteCopyScanStats::default();
    let mut planned_destinations: HashSet<PathBuf> = HashSet::new();
    for (index, source_path) in request.source_paths.iter().enumerate() {
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(RemoteManifestPurpose::RemoteCopy.cancellation_error());
        }
        let policy = request
            .conflict_policies
            .get(index)
            .copied()
            .unwrap_or(UploadConflictPolicy::Fail);
        match plan_remote_copy(
            index,
            source,
            destination,
            Path::new(source_path),
            &destination_directory,
            policy,
            same_server,
            &mut planned_destinations,
            &cancel_flag,
        ) {
            Ok(Some(task)) => {
                scan_stats.combine(task.manifest.remote_copy_stats());
                tasks.push(task);
            }
            Ok(None) => items.push((index, remote_copy_item(source_path, Ok(None), Vec::new()))),
            Err(error) => {
                if cancel_flag.load(AtomicOrdering::SeqCst) {
                    return Err(RemoteManifestPurpose::RemoteCopy.cancellation_error());
                }
                items.push((index, remote_copy_item(source_path, Err(error), Vec::new())));
            }
        }
    }

    metrics.set_inventory(scan_stats.total_bytes, scan_stats.total_files);
    metrics.start_phase(TransferPhase::Transfer);

    let mut progress =
        RemoteCopyProgressTracker::new(emitter, request.operation_id, cancel_flag, scan_stats);
    progress
        .emit()
        .map_err(|message| RemoteFsError::Other { message })?;

    let mut transfer_buffer = new_transfer_buffer();
    for task in tasks {
        progress
            .ensure_not_cancelled()
            .map_err(|message| RemoteFsError::Other { message })?;
        progress
            .set_phase(TransferProgressPhase::Transferring)
            .map_err(|message| RemoteFsError::Other { message })?;
        let mut item_warnings = Vec::new();
        let result = execute_remote_copy(
            source,
            destination,
            &task,
            &mut progress,
            &mut transfer_buffer,
            orphans,
            &mut item_warnings,
        )
        .map(|()| Some(path_to_string(&task.destination_path)));
        if result.is_err() {
            progress
                .ensure_not_cancelled()
                .map_err(|message| RemoteFsError::Other { message })?;
        }
        items.push((
            task.index,
            remote_copy_item(&request.source_paths[task.index], result, item_warnings),
        ));
    }

    metrics.start_phase(TransferPhase::Finalize);
    progress
        .set_phase(TransferProgressPhase::Finalizing)
        .map_err(|message| RemoteFsError::Other { message })?;
    progress
        .set_current_path(None)
        .map_err(|message| RemoteFsError::Other { message })?;
    items.sort_by_key(|(index, _)| *index);
    Ok(TransferBatchResult {
        items: items.into_iter().map(|(_, item)| item).collect(),
    })
}

fn remote_copy_item(
    source_path: &str,
    result: Result<Option<String>, RemoteFsError>,
    warnings: Vec<String>,
) -> TransferItemResult {
    let (status, destination_path, error) = match result {
        Ok(Some(path)) => (TransferItemStatus::Completed, Some(path), None),
        Ok(None) => (TransferItemStatus::Skipped, None, None),
        Err(RemoteFsError::Other { message }) => (TransferItemStatus::Failed, None, Some(message)),
        Err(error) => (TransferItemStatus::Failed, None, Some(format!("{error:?}"))),
    };
    TransferItemResult {
        source_path: source_path.to_owned(),
        destination_path,
        status,
        error,
        warnings,
    }
}

#[allow(clippy::too_many_arguments)]
fn plan_remote_copy(
    index: usize,
    source: &Sftp,
    destination: &Sftp,
    source_path: &Path,
    destination_directory: &Path,
    policy: UploadConflictPolicy,
    same_server: bool,
    planned_destinations: &mut HashSet<PathBuf>,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<Option<RemoteCopyTask>, RemoteFsError> {
    let name = source_path
        .file_name()
        .ok_or_else(|| RemoteFsError::Other {
            message: "remote source path has no file name".to_string(),
        })?;
    let destination_path = remote_join(destination_directory, &name.to_string_lossy());
    let stat = source
        .lstat(source_path)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to inspect remote source: {error}"),
        })?;
    let source_kind = kind_from_permissions(stat.perm);
    if same_server {
        validate_same_connection_copy_destination(
            &canonical_remote_entry(source, source_path)?,
            &destination_path,
            source_kind == RemoteFileKind::Directory,
        )?;
    }
    let destination_exists = remote_path_exists(destination, &destination_path)
        || planned_destinations.contains(&destination_path);
    let (allow_overwrite, replace_any) = if destination_exists {
        match remote_copy_destination_action(policy) {
            RemoteCopyDestinationAction::Skip => return Ok(None),
            RemoteCopyDestinationAction::Fail => {
                return Err(RemoteFsError::Other {
                    message: format!(
                        "remote destination already exists: {}",
                        destination_path.display()
                    ),
                });
            }
            RemoteCopyDestinationAction::Copy {
                allow_overwrite,
                replace_any,
            } => (allow_overwrite, replace_any),
        }
    } else {
        // Keep the caller's Overwrite/Replace semantics even when the target
        // did not exist at scan time so a concurrent creation or later item in
        // the same batch honors the requested policy.
        match remote_copy_destination_action(policy) {
            RemoteCopyDestinationAction::Copy {
                allow_overwrite,
                replace_any,
            } => (allow_overwrite, replace_any),
            RemoteCopyDestinationAction::Skip | RemoteCopyDestinationAction::Fail => (false, false),
        }
    };
    let manifest = build_remote_transfer_manifest(
        source,
        source_path,
        Some(stat),
        cancel_flag,
        0,
        RemoteManifestPurpose::RemoteCopy,
    )?;
    planned_destinations.insert(destination_path.clone());
    Ok(Some(RemoteCopyTask {
        index,
        manifest,
        destination_path,
        allow_overwrite,
        replace_any,
    }))
}

fn execute_remote_copy<E: TransferEventEmitter>(
    source: &Sftp,
    destination: &Sftp,
    task: &RemoteCopyTask,
    progress: &mut RemoteCopyProgressTracker<E>,
    transfer_buffer: &mut [u8],
    orphans: &SftpOrphanContext,
    warnings: &mut Vec<String>,
) -> Result<(), RemoteFsError> {
    let copy = |path: &Path,
                allow_overwrite,
                replace_any,
                progress: &mut RemoteCopyProgressTracker<E>,
                transfer_buffer: &mut [u8],
                deferred_dir_perms: &mut Vec<(PathBuf, FileStat)>,
                entry_orphans: &SftpOrphanContext,
                warnings: &mut Vec<String>| {
        copy_remote_entry_between(
            source,
            destination,
            &task.manifest,
            path,
            allow_overwrite,
            replace_any,
            progress,
            transfer_buffer,
            deferred_dir_perms,
            entry_orphans,
            warnings,
        )
    };
    if kind_from_permissions(task.manifest.stat.perm) == RemoteFileKind::Directory
        && (!task.allow_overwrite || task.replace_any)
    {
        let replace_warning =
            stage_remote_tree(destination, &task.destination_path, orphans, |payload| {
                let mut deferred_dir_perms = Vec::new();
                let tree_orphans = SftpOrphanContext::none();
                copy(
                    payload,
                    false,
                    false,
                    progress,
                    transfer_buffer,
                    &mut deferred_dir_perms,
                    &tree_orphans,
                    warnings,
                )?;
                progress
                    .ensure_not_cancelled()
                    .map_err(|message| RemoteFsError::Other { message })?;
                apply_deferred_directory_metadata(destination, &deferred_dir_perms);
                progress
                    .set_phase(TransferProgressPhase::Finalizing)
                    .map_err(|message| RemoteFsError::Other { message })?;
                finalize_remote_copy_staging(
                    destination,
                    payload,
                    &task.destination_path,
                    task.allow_overwrite,
                    task.replace_any,
                    orphans,
                )
            })?;
        if let Some(warning) = replace_warning {
            warnings.push(warning);
        }
        return Ok(());
    }
    let mut deferred_dir_perms = Vec::new();
    copy(
        &task.destination_path,
        task.allow_overwrite,
        task.replace_any,
        progress,
        transfer_buffer,
        &mut deferred_dir_perms,
        orphans,
        warnings,
    )?;
    apply_deferred_directory_metadata(destination, &deferred_dir_perms);
    Ok(())
}

fn canonical_remote_entry(sftp: &Sftp, path: &Path) -> Result<PathBuf, RemoteFsError> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let name = path.file_name().ok_or_else(|| RemoteFsError::Other {
        message: format!("remote path has no file name: {}", path.display()),
    })?;
    sftp.realpath(parent)
        .map(|resolved| remote_join(&resolved, &name.to_string_lossy()))
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to resolve remote copy source: {error}"),
        })
}

fn is_same_connection_target(
    source: &RemoteConnectionRequest,
    destination: &RemoteConnectionRequest,
) -> bool {
    connection_key(source) == connection_key(destination)
}

fn validate_same_connection_copy_destination(
    source_path: &Path,
    destination_path: &Path,
    source_is_directory: bool,
) -> Result<(), RemoteFsError> {
    if destination_path == source_path {
        return Err(RemoteFsError::Other {
            message: "cannot copy a remote entry onto itself".to_string(),
        });
    }
    if source_is_directory && destination_path.starts_with(source_path) {
        return Err(RemoteFsError::Other {
            message: "cannot copy a directory into itself".to_string(),
        });
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn copy_remote_entry_between<E: TransferEventEmitter>(
    source: &Sftp,
    destination: &Sftp,
    manifest: &RemoteTransferManifest,
    destination_path: &Path,
    allow_overwrite: bool,
    replace_any: bool,
    progress: &mut RemoteCopyProgressTracker<E>,
    transfer_buffer: &mut [u8],
    deferred_dir_perms: &mut Vec<(PathBuf, FileStat)>,
    orphans: &SftpOrphanContext,
    warnings: &mut Vec<String>,
) -> Result<(), RemoteFsError> {
    let source_path = manifest.source_path.as_path();
    progress
        .ensure_not_cancelled()
        .map_err(|message| RemoteFsError::Other { message })?;
    progress
        .set_current_path(Some(path_to_string(source_path)))
        .map_err(|message| RemoteFsError::Other { message })?;
    let stat = &manifest.stat;
    match kind_from_permissions(stat.perm) {
        RemoteFileKind::Directory => {
            // Overwrite merges into an existing destination directory; only
            // create it when it is missing. Keep newly created directories
            // owner-writable during transfer and restore strict source modes
            // bottom-up once all children succeed so read-only subtrees never
            // block writes or failure cleanup.
            let destination_is_directory = destination
                .lstat(destination_path)
                .map(|destination_stat| {
                    kind_from_permissions(destination_stat.perm) == RemoteFileKind::Directory
                })
                .unwrap_or(false);
            if !(allow_overwrite && destination_is_directory) {
                let working_mode = (stat.perm.unwrap_or(0o755) & 0o777) | 0o700;
                destination
                    .mkdir(destination_path, working_mode as i32)
                    .map_err(|error| RemoteFsError::Other {
                        message: format!("failed to create remote copy directory: {error}"),
                    })?;
            }
            for child in &manifest.children {
                let child_name =
                    child
                        .source_path
                        .file_name()
                        .ok_or_else(|| RemoteFsError::Other {
                            message: "remote child path has no file name".to_string(),
                        })?;
                copy_remote_entry_between(
                    source,
                    destination,
                    child,
                    &remote_join(destination_path, &child_name.to_string_lossy()),
                    allow_overwrite,
                    replace_any,
                    progress,
                    transfer_buffer,
                    deferred_dir_perms,
                    orphans,
                    warnings,
                )?;
            }
            deferred_dir_perms.push((destination_path.to_path_buf(), stat.clone()));
        }
        RemoteFileKind::Symlink => {
            let target = source
                .readlink(source_path)
                .map_err(|error| RemoteFsError::Other {
                    message: format!("failed to read remote source symlink: {error}"),
                })?;
            progress
                .ensure_not_cancelled()
                .map_err(|message| RemoteFsError::Other { message })?;
            let temp_path = remote_copy_staging_path(destination_path);
            let temp_lease = orphans.track(&temp_path, SftpRemoteOrphanKind::File);
            let mut staged = false;
            let result = (|| {
                destination
                    .symlink(&target, &temp_path)
                    .map_err(|error| RemoteFsError::Other {
                        message: format!("failed to stage remote destination symlink: {error}"),
                    })?;
                staged = true;
                progress
                    .ensure_not_cancelled()
                    .map_err(|message| RemoteFsError::Other { message })?;
                finalize_remote_copy_staging(
                    destination,
                    &temp_path,
                    destination_path,
                    allow_overwrite,
                    replace_any,
                    orphans,
                )
            })();
            match result {
                Ok(warning) => {
                    temp_lease.mark_resolved();
                    if let Some(warning) = warning {
                        warnings.push(warning);
                    }
                }
                Err(error) => {
                    if staged {
                        unlink_remote_temp_file(destination, &temp_path, temp_lease);
                    } else if !is_connection_error(&error) {
                        temp_lease.mark_resolved();
                    }
                    return Err(error);
                }
            }
        }
        _ => {
            if let Some(warning) = copy_remote_file_between(
                source,
                destination,
                source_path,
                destination_path,
                stat,
                allow_overwrite,
                replace_any,
                progress,
                transfer_buffer,
                orphans,
            )? {
                warnings.push(warning);
            }
        }
    }
    progress
        .set_current_path(Some(path_to_string(source_path)))
        .map_err(|message| RemoteFsError::Other { message })?;
    progress
        .finish_step()
        .map_err(|message| RemoteFsError::Other { message })
}

/// Stages a single file copy through a unique hidden temp file that is
/// renamed into place only after every byte is written: an interrupted copy
/// never leaves a partial file under the real name. Its unique staging path is
/// never mistaken for another operation's source; retries within this operation
/// reuse the same path and can still resume from their last offset.
#[allow(clippy::too_many_arguments)]
fn copy_remote_file_between<E: TransferEventEmitter>(
    source: &Sftp,
    destination: &Sftp,
    source_path: &Path,
    destination_path: &Path,
    source_stat: &FileStat,
    allow_overwrite: bool,
    replace_any: bool,
    progress: &mut RemoteCopyProgressTracker<E>,
    transfer_buffer: &mut [u8],
    orphans: &SftpOrphanContext,
) -> Result<Option<String>, RemoteFsError> {
    let temp_path = remote_copy_staging_path(destination_path);
    let temp_lease = orphans.track(&temp_path, SftpRemoteOrphanKind::File);
    let source_size = source_stat.size.unwrap_or(0);
    // Bytes already credited in the progress total for this file, so a resume
    // offset is credited exactly once no matter how many attempts run.
    let mut credited = 0u64;
    let mut attempt = 0u32;
    let result = loop {
        attempt += 1;
        match copy_remote_file_attempt(
            source,
            destination,
            source_path,
            destination_path,
            &temp_path,
            source_size,
            source_stat.perm,
            progress,
            &mut credited,
            transfer_buffer,
        ) {
            Ok(()) => break Ok(()),
            Err(error) => {
                if attempt >= REMOTE_COPY_MAX_ATTEMPTS || progress.ensure_not_cancelled().is_err() {
                    break Err(error);
                }
                warn!(
                    "remote copy attempt {attempt}/{REMOTE_COPY_MAX_ATTEMPTS} failed path={}: {error:?}; resuming from temp file",
                    destination_path.display()
                );
                if let Err(message) = sleep_remote_copy_retry_backoff(attempt, progress) {
                    break Err(RemoteFsError::Other { message });
                }
            }
        }
    };
    if let Err(error) = result {
        // Graceful failures and cancellations remove the temp file; if the
        // connection is already dead, the orphan journal retains the entry
        // for cleanup on next reconnect.
        unlink_remote_temp_file(destination, &temp_path, temp_lease);
        return Err(error);
    }
    if let Err(error) = destination.setstat(
        &temp_path,
        FileStat {
            size: None,
            uid: None,
            gid: None,
            perm: source_stat.perm.map(|mode| mode & 0o777),
            atime: source_stat.atime,
            mtime: source_stat.mtime,
        },
    ) {
        warn!(
            "failed to preserve remote copy metadata path={}: {error}",
            temp_path.display()
        );
    }
    if let Err(message) = progress.ensure_not_cancelled() {
        unlink_remote_temp_file(destination, &temp_path, temp_lease);
        return Err(RemoteFsError::Other { message });
    }
    match finalize_remote_copy_staging(
        destination,
        &temp_path,
        destination_path,
        allow_overwrite,
        replace_any,
        orphans,
    ) {
        Ok(warning) => {
            temp_lease.mark_resolved();
            Ok(warning)
        }
        Err(error) => {
            unlink_remote_temp_file(destination, &temp_path, temp_lease);
            Err(error)
        }
    }
}

fn remote_copy_rename_flags(allow_overwrite: bool) -> RenameFlags {
    let flags = RenameFlags::ATOMIC | RenameFlags::NATIVE;
    if allow_overwrite {
        flags | RenameFlags::OVERWRITE
    } else {
        flags
    }
}

fn finalize_remote_copy_staging(
    destination: &Sftp,
    temp_path: &Path,
    destination_path: &Path,
    allow_overwrite: bool,
    replace_any: bool,
    orphans: &SftpOrphanContext,
) -> Result<Option<String>, RemoteFsError> {
    // Be explicit about overwrite: ssh2 treats `None` as
    // ATOMIC|OVERWRITE|NATIVE, which would violate Fail semantics if another
    // client created the destination during the scan/transfer window.
    match destination.rename(
        temp_path,
        destination_path,
        Some(remote_copy_rename_flags(allow_overwrite)),
    ) {
        Ok(()) => Ok(None),
        Err(first_error) if allow_overwrite => finalize_remote_copy_with_backup(
            destination,
            temp_path,
            destination_path,
            replace_any,
            &first_error,
            orphans,
        ),
        Err(error) => Err(RemoteFsError::Other {
            message: format!(
                "failed to finalize remote copy {}: {error}",
                destination_path.display()
            ),
        }),
    }
}

fn finalize_remote_copy_with_backup(
    destination: &Sftp,
    temp_path: &Path,
    destination_path: &Path,
    replace_any: bool,
    first_error: &ssh2::Error,
    orphans: &SftpOrphanContext,
) -> Result<Option<String>, RemoteFsError> {
    let destination_stat =
        destination
            .lstat(destination_path)
            .map_err(|error| RemoteFsError::Other {
                message: format!(
                "failed to inspect remote copy target {} after rename error {first_error}: {error}",
                destination_path.display()
            ),
            })?;
    if kind_from_permissions(destination_stat.perm) == RemoteFileKind::Directory && !replace_any {
        return Err(RemoteFsError::Other {
            message: format!(
                "refusing to replace remote directory {} with a file or symlink after rename error: {first_error}",
                destination_path.display()
            ),
        });
    }

    let backup_path = remote_copy_backup_path(destination_path);
    // Keep the backup hidden from active directory listings, but do NOT
    // persist it into the orphan cleanup journal until the replacement rename
    // succeeds: until then, `backup_path` is the sole copy of the user's data.
    let mut backup_lease = orphans.track_active_only(&backup_path);
    if let Err(error) = destination.rename(
        destination_path,
        &backup_path,
        Some(remote_copy_rename_flags(false)),
    ) {
        let mapped = RemoteFsError::Other {
            message: format!(
                "failed to preserve remote copy target {} after rename error {first_error}: {error}",
                destination_path.display()
            ),
        };
        backup_lease.mark_resolved();
        return Err(mapped);
    }

    match destination.rename(
        temp_path,
        destination_path,
        Some(remote_copy_rename_flags(false)),
    ) {
        Ok(()) => match remove_remote_orphan_entry(destination, &backup_path) {
            Ok(_) => {
                backup_lease.mark_resolved();
                Ok(None)
            }
            Err(error) => {
                backup_lease.persist_as_orphan(SftpRemoteOrphanKind::Backup);
                warn!(
                    "Remote copy completed but failed to remove backup {}: {error:?}",
                    backup_path.display()
                );
                Ok(Some(backup_cleanup_warning_message(&backup_path)))
            }
        },
        Err(error) => {
            let rollback = match destination.rename(
                &backup_path,
                destination_path,
                Some(remote_copy_rename_flags(false)),
            ) {
                Ok(()) => {
                    backup_lease.mark_resolved();
                    "previous target restored".to_string()
                }
                Err(rollback_error) => format!(
                    "failed to restore previous target from {}: {rollback_error}",
                    backup_path.display()
                ),
            };
            Err(RemoteFsError::Other {
                message: format!(
                    "failed to finalize remote copy {}: {error} (after rename error: {first_error}; {rollback})",
                    destination_path.display()
                ),
            })
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn copy_remote_file_attempt<E: TransferEventEmitter>(
    source: &Sftp,
    destination: &Sftp,
    source_path: &Path,
    destination_path: &Path,
    temp_path: &Path,
    source_size: u64,
    source_perm: Option<u32>,
    progress: &mut RemoteCopyProgressTracker<E>,
    credited: &mut u64,
    transfer_buffer: &mut [u8],
) -> Result<(), RemoteFsError> {
    let temp_stat = destination.stat(temp_path).ok();
    let temp_exists = temp_stat.is_some();
    let temp_size = temp_stat.and_then(|stat| stat.size);
    let resume_offset = match remote_copy_resume(temp_size, source_size) {
        // Larger than the source can never belong to it: discard and restart.
        RemoteCopyResume::Restart => {
            let _ = destination.unlink(temp_path);
            0
        }
        RemoteCopyResume::Fresh => 0,
        RemoteCopyResume::Resume(offset) => offset,
        // A previous attempt wrote every byte but stopped before the rename;
        // skip the transfer and go straight to the finalize step.
        RemoteCopyResume::AlreadyComplete => source_size,
    };
    let resume_progress = uncredited_remote_copy_bytes(*credited, resume_offset);
    if resume_progress > 0 {
        progress
            .advance_bytes(resume_progress)
            .map_err(|message| RemoteFsError::Other { message })?;
        *credited = resume_offset;
    }
    if source_size > 0 && resume_offset == source_size {
        return Ok(());
    }
    let mut reader = source
        .open(source_path)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to open remote source: {error}"),
        })?;
    let mut flags = OpenFlags::CREATE | OpenFlags::WRITE;
    if !temp_exists {
        flags |= OpenFlags::EXCLUSIVE;
    }
    if resume_offset == 0 {
        // Fresh attempts truncate the temp file; resumed attempts keep what
        // is already written and continue at the offset.
        flags |= OpenFlags::TRUNCATE;
    }
    // Always create the staged temp file as owner-writable 0o600 so resuming a
    // read-only source file (e.g. 0444/0400) never hits Permission denied on
    // retry, and special bits (setuid/setgid) are never exposed before finalize.
    let _ = source_perm;
    let mut writer = destination
        .open_mode(temp_path, flags, 0o600, OpenType::File)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to create remote destination: {error}"),
        })?;
    if resume_offset > 0 {
        reader
            .seek(SeekFrom::Start(resume_offset))
            .map_err(|error| RemoteFsError::Other {
                message: format!("failed to seek remote source: {error}"),
            })?;
        writer
            .seek(SeekFrom::Start(resume_offset))
            .map_err(|error| RemoteFsError::Other {
                message: format!("failed to resume remote destination: {error}"),
            })?;
    }
    let mut attempt_offset = resume_offset;
    loop {
        progress
            .ensure_not_cancelled()
            .map_err(|message| RemoteFsError::Other { message })?;
        let read = match transfer_chunk(&mut reader, &mut writer, transfer_buffer) {
            Ok(read) => read,
            Err(TransferChunkError::Read(error)) => {
                return Err(RemoteFsError::Other {
                    message: format!("failed to read remote source: {error}"),
                });
            }
            Err(TransferChunkError::Write(error)) => {
                return Err(RemoteFsError::Other {
                    message: format!(
                        "failed to copy between remote hosts ({} at byte {attempt_offset}): {error}",
                        destination_path.display(),
                    ),
                });
            }
        };
        if read == 0 {
            break;
        }
        attempt_offset += read as u64;
        let progress_bytes = uncredited_remote_copy_bytes(*credited, attempt_offset);
        if progress_bytes > 0 {
            progress
                .advance_bytes(progress_bytes)
                .map_err(|message| RemoteFsError::Other { message })?;
            *credited = attempt_offset;
        }
    }
    writer.flush().map_err(|error| RemoteFsError::Other {
        message: format!("failed to flush remote destination: {error}"),
    })
}

/// Backoff between copy attempts, sliced so cancellation stays responsive.
fn sleep_remote_copy_retry_backoff<E: TransferEventEmitter>(
    attempt: u32,
    progress: &RemoteCopyProgressTracker<E>,
) -> Result<(), String> {
    let mut remaining = Duration::from_millis(REMOTE_COPY_RETRY_BACKOFF_BASE_MS << (attempt - 1));
    while !remaining.is_zero() {
        progress.ensure_not_cancelled()?;
        let slice = remaining.min(Duration::from_millis(100));
        thread::sleep(slice);
        remaining -= slice;
    }
    Ok(())
}

/// How a copy attempt should treat a temp file left by an earlier run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteCopyResume {
    /// No usable temp file: copy from the start.
    Fresh,
    /// Continue writing at this byte offset.
    Resume(u64),
    /// The temp file already holds the whole source: only the rename is left.
    AlreadyComplete,
    /// The temp file is larger than the source and cannot belong to it.
    Restart,
}

fn remote_copy_resume(temp_size: Option<u64>, source_size: u64) -> RemoteCopyResume {
    match temp_size {
        None | Some(0) => RemoteCopyResume::Fresh,
        Some(size) if size < source_size => RemoteCopyResume::Resume(size),
        Some(size) if size == source_size => RemoteCopyResume::AlreadyComplete,
        Some(_) => RemoteCopyResume::Restart,
    }
}

fn uncredited_remote_copy_bytes(credited: u64, completed_offset: u64) -> u64 {
    completed_offset.saturating_sub(credited)
}

fn unique_remote_hidden_path(destination_path: &Path, purpose: &str) -> PathBuf {
    // Do not append to the destination name: a valid 255-byte remote filename
    // would otherwise make every staging/backup path exceed NAME_MAX.
    // Do not use `Path::with_file_name`: on Windows it inserts `\` instead of
    // `/` into POSIX remote paths.
    let normalized = path_to_string(destination_path);
    let trimmed = normalized.trim_end_matches('/');
    let parent = match trimmed.rsplit_once('/') {
        Some(("", _)) | None => "/",
        Some((dir, _)) => dir,
    };
    remote_join(
        Path::new(parent),
        &format!(".shellspan-{purpose}-{}", Uuid::new_v4()),
    )
}

fn remote_copy_staging_path(destination_path: &Path) -> PathBuf {
    unique_remote_hidden_path(destination_path, "copy")
}

fn remote_copy_backup_path(destination_path: &Path) -> PathBuf {
    unique_remote_hidden_path(destination_path, "copy-backup")
}

fn upload_temp_path(destination_path: &Path) -> PathBuf {
    unique_remote_hidden_path(destination_path, "upload")
}

fn upload_backup_path(destination_path: &Path) -> PathBuf {
    unique_remote_hidden_path(destination_path, "upload-backup")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OrphanRemovalOutcome {
    Removed,
    AlreadyMissing,
}

fn backup_cleanup_warning_message(backup_path: &Path) -> String {
    path_to_string(backup_path)
}

fn unlink_remote_temp_file(sftp: &Sftp, temp_path: &Path, lease: SftpOrphanLease) {
    match sftp.unlink(temp_path) {
        Ok(()) => lease.mark_resolved(),
        Err(error) if is_remote_path_missing(&error) => lease.mark_resolved(),
        Err(error) => {
            warn!(
                "Failed to remove remote temp file {}: {error}",
                temp_path.display()
            );
        }
    }
}

fn apply_deferred_directory_metadata(sftp: &Sftp, directories: &[(PathBuf, FileStat)]) {
    for (path, stat) in directories {
        if let Err(error) = sftp.setstat(
            path,
            FileStat {
                size: None,
                uid: None,
                gid: None,
                perm: stat.perm.map(|mode| mode & 0o777),
                atime: stat.atime,
                mtime: stat.mtime,
            },
        ) {
            warn!(
                "failed to restore remote directory metadata path={}: {error}",
                path.display()
            );
        }
    }
}

fn stage_remote_tree<T>(
    sftp: &Sftp,
    destination: &Path,
    orphans: &SftpOrphanContext,
    write: impl FnOnce(&Path) -> Result<T, RemoteFsError>,
) -> Result<T, RemoteFsError> {
    let staging = unique_remote_hidden_path(destination, "tree");
    let staging_lease = orphans.track(&staging, SftpRemoteOrphanKind::Tree);
    if let Err(error) = sftp.mkdir(&staging, 0o700) {
        let mapped = RemoteFsError::Other {
            message: format!("failed to create remote staging directory: {error}"),
        };
        if !is_connection_error(&mapped) {
            staging_lease.mark_resolved();
        }
        return Err(mapped);
    }
    let result = write(&remote_join(&staging, "payload"));
    match remove_remote_orphan_entry(sftp, &staging) {
        Ok(_) => staging_lease.mark_resolved(),
        Err(error) => {
            warn!(
                "Failed to remove remote staging directory {}: {error:?}",
                staging.display()
            );
        }
    }
    result
}

#[cfg(test)]
fn remove_remote_entry_simple(sftp: &Sftp, path: &Path) -> Result<(), RemoteFsError> {
    remove_remote_tree_entry(sftp, path, None, 0)
}

pub(crate) fn remove_remote_orphan_entry(
    sftp: &Sftp,
    path: &Path,
) -> Result<OrphanRemovalOutcome, RemoteFsError> {
    let stat = match sftp.lstat(path) {
        Ok(stat) => stat,
        Err(error) if is_remote_path_missing(&error) => {
            return Ok(OrphanRemovalOutcome::AlreadyMissing);
        }
        Err(error) => {
            return Err(RemoteFsError::Other {
                message: format!("failed to inspect remote orphan path: {error}"),
            });
        }
    };
    remove_remote_tree_entry(sftp, path, stat.perm, 0)?;
    Ok(OrphanRemovalOutcome::Removed)
}

fn validate_remote_cleanup_child_name(filename: &Path) -> Result<Option<OsString>, RemoteFsError> {
    let name = filename.as_os_str();
    if name == "." || name == ".." {
        return Ok(None);
    }
    #[cfg(unix)]
    let raw_bytes: &[u8] = {
        use std::os::unix::ffi::OsStrExt;
        name.as_bytes()
    };
    #[cfg(not(unix))]
    let owned = name.to_string_lossy();
    #[cfg(not(unix))]
    let raw_bytes: &[u8] = owned.as_bytes();

    if raw_bytes.is_empty()
        || raw_bytes
            .iter()
            .any(|byte| matches!(byte, b'/' | b'\\' | b'\0'))
    {
        return Err(RemoteFsError::Other {
            message: format!(
                "remote server returned an unsafe directory entry name during cleanup: {:?}",
                filename
            ),
        });
    }
    Ok(Some(name.to_os_string()))
}

fn remote_join_os(parent: &Path, child: &OsString) -> PathBuf {
    if parent == Path::new("/") {
        let mut joined = OsString::from("/");
        joined.push(child);
        PathBuf::from(joined)
    } else {
        let mut joined = parent.as_os_str().to_os_string();
        #[cfg(unix)]
        let needs_sep = {
            use std::os::unix::ffi::OsStrExt;
            !joined.is_empty() && !joined.as_bytes().ends_with(b"/")
        };
        #[cfg(not(unix))]
        let needs_sep = {
            let text = joined.to_string_lossy();
            !text.is_empty() && !text.ends_with('/') && !text.ends_with('\\')
        };
        if needs_sep {
            joined.push("/");
        }
        joined.push(child);
        PathBuf::from(joined)
    }
}

fn read_cleanup_directory_batch_from_handle(
    dir: &mut ssh2::File,
    failed_children: &HashSet<OsString>,
) -> Result<(Vec<(OsString, FileStat)>, bool), RemoteFsError> {
    let mut batch = Vec::new();
    let mut reached_eof = false;
    while batch.len() < REMOTE_CLEANUP_BATCH_SIZE {
        match dir.readdir() {
            Ok((filename, stat)) => {
                let Some(name) = validate_remote_cleanup_child_name(&filename)? else {
                    continue;
                };
                if failed_children.contains(&name) {
                    continue;
                }
                batch.push((name, stat));
            }
            Err(error) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_FILE) => {
                reached_eof = true;
                break;
            }
            Err(error) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_EAGAIN) => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => {
                return Err(RemoteFsError::Other {
                    message: format!("failed to read remote directory for cleanup: {error}"),
                });
            }
        }
    }
    Ok((batch, reached_eof))
}

fn ensure_cleanup_directory_writable(sftp: &Sftp, path: &Path, perm: Option<u32>) {
    if perm.is_some_and(|mode| (mode & 0o700) == 0o700) {
        return;
    }
    let writable_mode = perm.map_or(0o700, |mode| (mode & 0o777) | 0o700);
    let _ = sftp.setstat(
        path,
        FileStat {
            size: None,
            uid: None,
            gid: None,
            perm: Some(writable_mode),
            atime: None,
            mtime: None,
        },
    );
}

fn remove_remote_tree_entry(
    sftp: &Sftp,
    path: &Path,
    perm: Option<u32>,
    depth: u32,
) -> Result<(), RemoteFsError> {
    ensure_remote_recursion_depth(depth)?;
    let perm = match perm {
        Some(perm) => Some(perm),
        None => match sftp.lstat(path) {
            Ok(stat) => stat.perm,
            Err(error) if is_remote_path_missing(&error) => return Ok(()),
            Err(error) => {
                return Err(RemoteFsError::Other {
                    message: format!("failed to inspect remote destination: {error}"),
                });
            }
        },
    };
    if kind_from_permissions(perm) == RemoteFileKind::Directory {
        ensure_cleanup_directory_writable(sftp, path, perm);
        let mut failed_children = HashSet::new();
        let mut first_error: Option<RemoteFsError> = None;
        loop {
            let mut dir = sftp.opendir(path).map_err(|error| RemoteFsError::Other {
                message: format!("failed to open remote directory for cleanup: {error}"),
            })?;
            let mut removed_any_in_pass = false;
            let mut pending_subdirs: Vec<(OsString, Option<u32>)> = Vec::new();
            let reached_eof = loop {
                let (batch, eof) =
                    read_cleanup_directory_batch_from_handle(&mut dir, &failed_children)?;
                if batch.is_empty() {
                    break eof;
                }
                for (child_name, child_stat) in batch {
                    // Defer child directories until after `dir` is closed so
                    // deep trees never hold >1 SFTP directory handle open and
                    // exhaust OpenSSH's per-session handle cap (~100 handles).
                    if kind_from_permissions(child_stat.perm) == RemoteFileKind::Directory {
                        pending_subdirs.push((child_name, child_stat.perm));
                        continue;
                    }
                    let child_path = remote_join_os(path, &child_name);
                    match remove_remote_tree_entry(sftp, &child_path, child_stat.perm, depth + 1) {
                        Ok(()) => {
                            removed_any_in_pass = true;
                        }
                        Err(error) => {
                            if is_connection_error(&error) {
                                return Err(error);
                            }
                            failed_children.insert(child_name);
                            if first_error.is_none() {
                                first_error = Some(error);
                            }
                            if failed_children.len() >= MAX_CLEANUP_FAILURES_PER_DIR {
                                break;
                            }
                        }
                    }
                }
                if eof
                    || pending_subdirs.len() >= REMOTE_CLEANUP_BATCH_SIZE
                    || failed_children.len() >= MAX_CLEANUP_FAILURES_PER_DIR
                {
                    break eof;
                }
            };
            drop(dir);

            for (subdir_name, subdir_perm) in pending_subdirs {
                if failed_children.len() >= MAX_CLEANUP_FAILURES_PER_DIR {
                    break;
                }
                let child_path = remote_join_os(path, &subdir_name);
                match remove_remote_tree_entry(sftp, &child_path, subdir_perm, depth + 1) {
                    Ok(()) => {
                        removed_any_in_pass = true;
                    }
                    Err(error) => {
                        if is_connection_error(&error) {
                            return Err(error);
                        }
                        failed_children.insert(subdir_name);
                        if first_error.is_none() {
                            first_error = Some(error);
                        }
                    }
                }
            }

            if failed_children.len() >= MAX_CLEANUP_FAILURES_PER_DIR || first_error.is_some() {
                break;
            }
            if !reached_eof && removed_any_in_pass {
                continue;
            }
            match sftp.rmdir(path) {
                Ok(()) => return Ok(()),
                Err(error) if is_remote_path_missing(&error) => return Ok(()),
                Err(_) if removed_any_in_pass => {
                    // Some filesystems skip entries when unlinking during an
                    // active readdir stream; do another pass if progress was made.
                    continue;
                }
                Err(error) => {
                    return Err(RemoteFsError::Other {
                        message: format!("failed to replace remote directory: {error}"),
                    });
                }
            }
        }
        if let Some(error) = first_error {
            return Err(error);
        }
        match sftp.rmdir(path) {
            Ok(()) => Ok(()),
            Err(error) if is_remote_path_missing(&error) => Ok(()),
            Err(error) => Err(RemoteFsError::Other {
                message: format!("failed to replace remote directory: {error}"),
            }),
        }
    } else {
        match sftp.unlink(path) {
            Ok(()) => Ok(()),
            Err(error) if is_remote_path_missing(&error) => Ok(()),
            Err(error) => Err(RemoteFsError::Other {
                message: format!("failed to replace remote file: {error}"),
            }),
        }
    }
}

fn validate_remote_child_name(filename: &Path) -> Result<Option<String>, RemoteFsError> {
    let name = filename.to_str().ok_or_else(|| RemoteFsError::Other {
        message: "remote directory entry name is not valid UTF-8".to_string(),
    })?;
    if name == "." || name == ".." {
        return Ok(None);
    }
    if name.is_empty() || name.contains(['/', '\\', '\0']) {
        return Err(RemoteFsError::Other {
            message: format!("remote server returned an unsafe directory entry name: {name:?}"),
        });
    }
    Ok(Some(name.to_owned()))
}

fn safe_readdir_entries(
    sftp: &Sftp,
    directory: &Path,
) -> Result<Vec<(PathBuf, FileStat)>, RemoteFsError> {
    let mut dir = sftp
        .opendir(directory)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to open remote directory: {error}"),
        })?;
    let mut entries = Vec::new();
    loop {
        match dir.readdir() {
            Ok((filename, stat)) => {
                let Some(name) = validate_remote_child_name(&filename)? else {
                    continue;
                };
                if entries.len() >= MAX_REMOTE_DIRECTORY_ENTRIES {
                    return Err(RemoteFsError::Other {
                        message: format!(
                            "remote directory exceeds the maximum supported entry count of {MAX_REMOTE_DIRECTORY_ENTRIES}"
                        ),
                    });
                }
                entries.push((remote_join(directory, &name), stat));
            }
            Err(error) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_FILE) => break,
            Err(error) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_EAGAIN) => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => {
                return Err(RemoteFsError::Other {
                    message: format!("failed to read remote directory: {error}"),
                });
            }
        }
    }
    Ok(entries)
}

fn checkout_or_connect_interactive_sftp(
    connection: &RemoteConnectionRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    cancel_flag: &AtomicBool,
    cancelled_message: &str,
) -> Result<(Arc<std::sync::Mutex<crate::models::ConnectedSftp>>, bool), RemoteFsError> {
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return Err(RemoteFsError::Other {
            message: cancelled_message.to_string(),
        });
    }
    if let Some(pool) = pool {
        match pool.checkout_interactive(connection, Some(cancel_flag)) {
            Ok(Some(reused)) => return Ok((reused, true)),
            Ok(None) => {}
            Err(error) => {
                if cancel_flag.load(AtomicOrdering::SeqCst) {
                    return Err(RemoteFsError::Other {
                        message: cancelled_message.to_string(),
                    });
                }
                return Err(RemoteFsError::from_connection_error(error));
            }
        }
    }
    let fresh = connect_dedicated_sftp_cancellable(
        connection,
        known_hosts,
        cancel_flag,
        cancelled_message,
    )?;
    Ok((fresh, false))
}

fn maybe_return_interactive_sftp(
    pool: Option<&SftpPool>,
    connection: &RemoteConnectionRequest,
    connected: Arc<std::sync::Mutex<crate::models::ConnectedSftp>>,
    cancel_flag: &AtomicBool,
    is_error_connection_failure: bool,
) {
    if is_error_connection_failure || cancel_flag.load(AtomicOrdering::SeqCst) {
        return;
    }
    let Some(pool) = pool else {
        return;
    };
    let still_authenticated = connected
        .lock()
        .map(|guard| guard.session.authenticated())
        .unwrap_or(false);
    if still_authenticated {
        pool.checkin_interactive(connection, connected);
    }
}

pub(crate) fn open_remote_file_blocking(
    request: OpenRemoteFileRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    open_root: &Path,
    cancel_flag: Arc<AtomicBool>,
) -> Result<(), RemoteFsError> {
    let (local_path, temp_directory) =
        download_remote_open_copy(&request, pool, known_hosts, open_root, &cancel_flag)?;

    // The dedicated SFTP connection is returned to the interactive pool or
    // closed before invoking the external application.
    ensure_remote_file_read_not_cancelled(&cancel_flag)?;
    let launched = if let Some(application_id) = &request.application_id {
        crate::file_actions::open_with_application(&local_path, application_id)
            .map_err(|message| RemoteFsError::Other { message })?
    } else {
        open_path_with_default_app(&local_path)?;
        true
    };
    if launched {
        temp_directory.preserve();
    }
    Ok(())
}

fn download_remote_open_copy(
    request: &OpenRemoteFileRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    open_root: &Path,
    cancel_flag: &AtomicBool,
) -> Result<(PathBuf, OpenTempDirectory), RemoteFsError> {
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_download_open_copy(request, open_root, cancel_flag);
    }
    // Always uses a dedicated SSH/SFTP session (never the shared browsing
    // pool mutex), opportunistically borrowing an idle interactive session.
    let (connected, reused) = match OPEN_REMOTE_FILE_CONNECTION_MODE {
        RemoteFileReadConnectionMode::Dedicated => checkout_or_connect_interactive_sftp(
            &request.connection,
            pool,
            known_hosts,
            cancel_flag,
            REMOTE_FILE_READ_CANCELLED_MESSAGE,
        )?,
    };
    let first_attempt =
        download_remote_open_copy_with_connection(request, &connected, open_root, cancel_flag);
    match first_attempt {
        Ok(result) => {
            maybe_return_interactive_sftp(pool, &request.connection, connected, cancel_flag, false);
            Ok(result)
        }
        Err(error)
            if reused
                && is_connection_error(&error)
                && !cancel_flag.load(AtomicOrdering::SeqCst) =>
        {
            drop(connected);
            let fresh = connect_dedicated_sftp_cancellable(
                &request.connection,
                known_hosts,
                cancel_flag,
                REMOTE_FILE_READ_CANCELLED_MESSAGE,
            )?;
            let retry_result =
                download_remote_open_copy_with_connection(request, &fresh, open_root, cancel_flag);
            let retry_conn_err = retry_result.as_ref().is_err_and(is_connection_error);
            maybe_return_interactive_sftp(
                pool,
                &request.connection,
                fresh,
                cancel_flag,
                retry_conn_err,
            );
            retry_result
        }
        Err(error) => {
            maybe_return_interactive_sftp(
                pool,
                &request.connection,
                connected,
                cancel_flag,
                is_connection_error(&error),
            );
            Err(error)
        }
    }
}

fn download_remote_open_copy_with_connection(
    request: &OpenRemoteFileRequest,
    connected: &Arc<std::sync::Mutex<crate::models::ConnectedSftp>>,
    open_root: &Path,
    cancel_flag: &AtomicBool,
) -> Result<(PathBuf, OpenTempDirectory), RemoteFsError> {
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _transfer_timeout = TransferTimeoutGuard::new(&connected.session);
    let remote_path = Path::new(&request.path);
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let stat_result = connected.sftp.lstat(remote_path);
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let stat = stat_result.map_err(|error| RemoteFsError::Other {
        message: format!("failed to inspect remote file: {error}"),
    })?;

    if kind_from_permissions(stat.perm) == RemoteFileKind::Directory {
        return Err(RemoteFsError::Other {
            message: "cannot open a directory with an external application".to_string(),
        });
    }

    // `sftp.open` follows symlinks, so only resolve the target with a second
    // `stat` round-trip when `lstat` actually observed a symlink.
    let target_stat = if kind_from_permissions(stat.perm) == RemoteFileKind::Symlink {
        ensure_remote_file_read_not_cancelled(cancel_flag)?;
        let target_stat_result = connected.sftp.stat(remote_path);
        ensure_remote_file_read_not_cancelled(cancel_flag)?;
        target_stat_result.map_err(|error| RemoteFsError::Other {
            message: format!("failed to inspect remote file target: {error}"),
        })?
    } else {
        stat
    };
    match kind_from_permissions(target_stat.perm) {
        RemoteFileKind::Directory => {
            return Err(RemoteFsError::Other {
                message: "cannot open a directory with an external application".to_string(),
            });
        }
        RemoteFileKind::File => {}
        _ => {
            return Err(RemoteFsError::Other {
                message: "cannot open a special remote file".to_string(),
            });
        }
    }
    let target_size = target_stat.size.unwrap_or(0);
    if target_size > OPEN_FILE_SIZE_LIMIT {
        return Err(RemoteFsError::Other {
            message: format!(
                "file too large to open: {} bytes (limit: {} bytes)",
                target_size, OPEN_FILE_SIZE_LIMIT
            ),
        });
    }

    // Local copies of remotely-opened files live under ShellSpan's
    // build-specific data directory so they survive reboots (retention
    // cleanup bounds their lifetime).
    prepare_private_open_root(open_root)?;
    cleanup_stale_open_temp_files(open_root);

    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let remote_file_result = connected.sftp.open(remote_path);
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let mut remote_file = remote_file_result.map_err(|error| RemoteFsError::Other {
        message: format!("failed to open remote file: {error}"),
    })?;
    let temp_directory = OpenTempDirectory::create(open_root)?;
    let local_path = temp_directory.path.join(open_temp_file_name(&request.path));
    let mut local_file = create_private_open_temp_file(&local_path)?;
    copy_remote_file_for_open_with_limit(
        &mut remote_file,
        &mut local_file,
        OPEN_FILE_SIZE_LIMIT,
        cancel_flag,
    )?;
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    local_file.flush().map_err(|error| RemoteFsError::Other {
        message: format!("failed to finalize temp file: {error}"),
    })?;
    drop(local_file);
    mark_remote_open_quarantine(&local_path);

    Ok((local_path, temp_directory))
}

fn mark_remote_open_quarantine(path: &Path) {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::time::UNIX_EPOCH;

        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or(0);
        let value = format!("0081;{timestamp:08x};ShellSpan;");
        let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
            return;
        };
        let Ok(attr_name) = CString::new("com.apple.quarantine") else {
            return;
        };
        // SAFETY: c_path and attr_name are NUL-terminated C strings and value bytes
        // stay live for the duration of the setxattr call.
        let rc = unsafe {
            libc::setxattr(
                c_path.as_ptr(),
                attr_name.as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
                0,
            )
        };
        if rc != 0 {
            warn!(
                "failed to set macOS quarantine attribute on remote open copy {}: {}",
                path.display(),
                io::Error::last_os_error()
            );
        }
    }

    #[cfg(windows)]
    {
        let ads_path = format!("{}:Zone.Identifier", path.to_string_lossy());
        if let Err(error) = fs::write(&ads_path, "[ZoneTransfer]\r\nZoneId=3\r\n") {
            warn!(
                "failed to write Windows Zone.Identifier on remote open copy {}: {error}",
                path.display()
            );
        }
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = path;
}

pub(crate) const PREVIEW_COMPLETE_FILE_SIZE_LIMIT: u64 = 16 * 1024 * 1024;
pub(crate) const PREVIEW_TEXT_PREFIX_SIZE_LIMIT: u64 = 256 * 1024;

pub(crate) fn read_remote_file_raw_blocking(
    request: ReadRemoteFileRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    cancel_flag: Arc<AtomicBool>,
) -> Result<RawFilePreviewResponse, RemoteFsError> {
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_read_file_raw(request, &cancel_flag);
    }
    read_remote_file_raw_inner(request, pool, known_hosts, &cancel_flag)
}

fn read_remote_file_raw_inner(
    request: ReadRemoteFileRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    cancel_flag: &AtomicBool,
) -> Result<RawFilePreviewResponse, RemoteFsError> {
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let (connected, reused) = match PREVIEW_REMOTE_FILE_CONNECTION_MODE {
        RemoteFileReadConnectionMode::Dedicated => checkout_or_connect_interactive_sftp(
            &request.connection,
            pool,
            known_hosts,
            cancel_flag,
            REMOTE_FILE_READ_CANCELLED_MESSAGE,
        )?,
    };
    let first_attempt = read_remote_file_raw_with_connection(&request, &connected, cancel_flag);
    match first_attempt {
        Ok(result) => {
            maybe_return_interactive_sftp(pool, &request.connection, connected, cancel_flag, false);
            Ok(result)
        }
        Err(error)
            if reused
                && is_connection_error(&error)
                && !cancel_flag.load(AtomicOrdering::SeqCst) =>
        {
            drop(connected);
            let fresh = connect_dedicated_sftp_cancellable(
                &request.connection,
                known_hosts,
                cancel_flag,
                REMOTE_FILE_READ_CANCELLED_MESSAGE,
            )?;
            let retry_result = read_remote_file_raw_with_connection(&request, &fresh, cancel_flag);
            let retry_conn_err = retry_result.as_ref().is_err_and(is_connection_error);
            maybe_return_interactive_sftp(
                pool,
                &request.connection,
                fresh,
                cancel_flag,
                retry_conn_err,
            );
            retry_result
        }
        Err(error) => {
            maybe_return_interactive_sftp(
                pool,
                &request.connection,
                connected,
                cancel_flag,
                is_connection_error(&error),
            );
            Err(error)
        }
    }
}

fn read_remote_file_raw_with_connection(
    request: &ReadRemoteFileRequest,
    connected: &Arc<std::sync::Mutex<crate::models::ConnectedSftp>>,
    cancel_flag: &AtomicBool,
) -> Result<RawFilePreviewResponse, RemoteFsError> {
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let remote_path = Path::new(&request.path);

    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let stat_result = connected.sftp.lstat(remote_path);
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let stat = stat_result.map_err(|error| RemoteFsError::Other {
        message: format!("failed to inspect remote file: {error}"),
    })?;

    if kind_from_permissions(stat.perm) == RemoteFileKind::Directory {
        return Err(RemoteFsError::Other {
            message: "cannot preview a directory".to_string(),
        });
    }

    let file_name = remote_path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "remote-file".to_string());

    // `sftp.open` follows symlinks, so only pay for a second `stat` round-trip
    // when `lstat` observed a symlink. Oversized files still return metadata,
    // allowing the UI to offer opening them with the system application instead
    // of a toast.
    let target_stat = if kind_from_permissions(stat.perm) == RemoteFileKind::Symlink {
        ensure_remote_file_read_not_cancelled(cancel_flag)?;
        let target_stat_result = connected.sftp.stat(remote_path);
        ensure_remote_file_read_not_cancelled(cancel_flag)?;
        target_stat_result.map_err(|error| RemoteFsError::Other {
            message: format!("failed to inspect remote file target: {error}"),
        })?
    } else {
        stat.clone()
    };
    match kind_from_permissions(target_stat.perm) {
        RemoteFileKind::Directory => {
            return Err(RemoteFsError::Other {
                message: "cannot preview a directory".to_string(),
            });
        }
        RemoteFileKind::File => {}
        _ => {
            return Err(RemoteFsError::Other {
                message: "cannot preview a special remote file".to_string(),
            });
        }
    }
    let size = target_stat.size.unwrap_or(stat.size.unwrap_or(0));
    let requires_complete_file = preview_extension_requires_complete_file(&file_name);
    let read_limit = if requires_complete_file {
        PREVIEW_COMPLETE_FILE_SIZE_LIMIT
    } else {
        PREVIEW_TEXT_PREFIX_SIZE_LIMIT
    };
    if requires_complete_file && size > read_limit {
        return Ok(RawFilePreviewResponse {
            path: request.path.clone(),
            name: file_name,
            size,
            is_text: false,
            content_encoding: "none".to_string(),
            truncated: true,
            payload: Vec::new(),
        });
    }

    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let remote_file_result = connected.sftp.open(remote_path);
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let mut remote_file = remote_file_result.map_err(|error| RemoteFsError::Other {
        message: format!("failed to open remote file: {error}"),
    })?;

    // Read one byte beyond the relevant limit so growth after `stat` is still
    // detected. Complete-file formats are rejected; text and inspection
    // formats keep a bounded prefix and report `truncated`.
    let mut buffer = Vec::with_capacity((size.min(read_limit) + 1) as usize);
    copy_remote_file_read_with_cancellation(
        &mut remote_file,
        &mut buffer,
        Some(read_limit + 1),
        cancel_flag,
    )
    .map_err(|error| {
        map_remote_file_read_io_error(error, cancel_flag, "failed to read remote file")
    })?;
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let mut truncated = size > read_limit;
    if buffer.len() as u64 > read_limit && requires_complete_file {
        return Ok(RawFilePreviewResponse {
            path: request.path.clone(),
            name: file_name,
            size,
            is_text: false,
            content_encoding: "none".to_string(),
            truncated: true,
            payload: Vec::new(),
        });
    }
    if buffer.len() as u64 > read_limit {
        buffer.truncate(read_limit as usize);
        truncated = true;
    }

    let decoded_text = decode_file_preview_text(&file_name, &buffer, truncated);
    let (payload, is_text, content_encoding) = match decoded_text {
        Some(text) => (text.into_bytes(), true, "utf8".to_string()),
        None => (buffer, false, "binary".to_string()),
    };

    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    Ok(RawFilePreviewResponse {
        path: request.path.clone(),
        name: file_name,
        size,
        is_text,
        content_encoding,
        truncated,
        payload,
    })
}

pub(crate) fn read_remote_file_for_edit_blocking(
    request: ReadRemoteFileRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    cancel_flag: Arc<AtomicBool>,
) -> Result<ReadEditableFileResponse, RemoteFsError> {
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_read_file_for_edit(request, &cancel_flag);
    }
    read_remote_file_for_edit_inner(request, pool, known_hosts, &cancel_flag)
}

fn read_remote_file_for_edit_inner(
    request: ReadRemoteFileRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    cancel_flag: &AtomicBool,
) -> Result<ReadEditableFileResponse, RemoteFsError> {
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let (connected, reused) = checkout_or_connect_interactive_sftp(
        &request.connection,
        pool,
        known_hosts,
        cancel_flag,
        REMOTE_FILE_READ_CANCELLED_MESSAGE,
    )?;
    let first_attempt =
        read_remote_file_for_edit_with_connection(&request, &connected, cancel_flag);
    match first_attempt {
        Ok(result) => {
            maybe_return_interactive_sftp(pool, &request.connection, connected, cancel_flag, false);
            Ok(result)
        }
        Err(error)
            if reused
                && is_connection_error(&error)
                && !cancel_flag.load(AtomicOrdering::SeqCst) =>
        {
            drop(connected);
            let fresh = connect_dedicated_sftp_cancellable(
                &request.connection,
                known_hosts,
                cancel_flag,
                REMOTE_FILE_READ_CANCELLED_MESSAGE,
            )?;
            let retry_result =
                read_remote_file_for_edit_with_connection(&request, &fresh, cancel_flag);
            let retry_conn_err = retry_result.as_ref().is_err_and(is_connection_error);
            maybe_return_interactive_sftp(
                pool,
                &request.connection,
                fresh,
                cancel_flag,
                retry_conn_err,
            );
            retry_result
        }
        Err(error) => {
            maybe_return_interactive_sftp(
                pool,
                &request.connection,
                connected,
                cancel_flag,
                is_connection_error(&error),
            );
            Err(error)
        }
    }
}

fn read_remote_file_for_edit_with_connection(
    request: &ReadRemoteFileRequest,
    connected: &Arc<std::sync::Mutex<crate::models::ConnectedSftp>>,
    cancel_flag: &AtomicBool,
) -> Result<ReadEditableFileResponse, RemoteFsError> {
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let remote_path = Path::new(&request.path);

    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let target_stat = connected
        .sftp
        .stat(remote_path)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to inspect remote file: {error}"),
        })?;
    ensure_remote_file_read_not_cancelled(cancel_flag)?;

    match kind_from_permissions(target_stat.perm) {
        RemoteFileKind::Directory => {
            return Err(RemoteFsError::Other {
                message: "cannot edit a directory".to_string(),
            });
        }
        RemoteFileKind::File => {}
        _ => {
            return Err(RemoteFsError::Other {
                message: "cannot edit a special remote file".to_string(),
            });
        }
    }

    let file_name = remote_path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "remote-file".to_string());
    let size = target_stat.size.unwrap_or(0);
    let modified_ms = target_stat
        .mtime
        .map(|seconds| seconds.saturating_mul(1000));

    let exceeds_edit_limit = size > EDIT_REMOTE_FILE_SIZE_LIMIT;
    let read_limit = if exceeds_edit_limit {
        PREVIEW_TEXT_PREFIX_SIZE_LIMIT
    } else {
        EDIT_REMOTE_FILE_SIZE_LIMIT
    };

    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let mut remote_file =
        connected
            .sftp
            .open(remote_path)
            .map_err(|error| RemoteFsError::Other {
                message: format!("failed to open remote file: {error}"),
            })?;
    let mut buffer = Vec::with_capacity((size.min(read_limit) + 1) as usize);
    copy_remote_file_read_with_cancellation(
        &mut remote_file,
        &mut buffer,
        Some(read_limit + 1),
        cancel_flag,
    )
    .map_err(|error| {
        map_remote_file_read_io_error(error, cancel_flag, "failed to read remote file")
    })?;
    ensure_remote_file_read_not_cancelled(cancel_flag)?;

    if exceeds_edit_limit || buffer.len() as u64 > EDIT_REMOTE_FILE_SIZE_LIMIT {
        if buffer.len() as u64 > PREVIEW_TEXT_PREFIX_SIZE_LIMIT {
            buffer.truncate(PREVIEW_TEXT_PREFIX_SIZE_LIMIT as usize);
        }
        let decoded_text = decode_file_preview_text(&file_name, &buffer, true);
        let (content, is_text, content_encoding) = match decoded_text {
            Some(text) => (text, true, "utf8".to_string()),
            None => (
                base64::engine::general_purpose::STANDARD.encode(&buffer),
                false,
                "base64".to_string(),
            ),
        };
        return Ok(ReadEditableFileResponse {
            path: request.path.clone(),
            name: file_name,
            content,
            size: size.max(EDIT_REMOTE_FILE_SIZE_LIMIT + 1),
            is_text,
            content_encoding,
            truncated: true,
            editable: false,
            large_file_mode: true,
            read_only_reason: Some(FileEditReadOnlyReason::TooLarge),
            line_ending: TextLineEnding::Lf,
            has_bom: false,
            sha256: None,
            modified_ms,
        });
    }

    match analyze_editable_utf8_bytes(&buffer) {
        Ok(analyzed) => Ok(ReadEditableFileResponse {
            path: request.path.clone(),
            name: file_name,
            content: analyzed.content,
            size: buffer.len() as u64,
            is_text: true,
            content_encoding: "utf8".to_string(),
            truncated: false,
            editable: true,
            large_file_mode: analyzed.large_file_mode,
            read_only_reason: None,
            line_ending: analyzed.line_ending,
            has_bom: analyzed.has_bom,
            sha256: Some(analyzed.sha256),
            modified_ms,
        }),
        Err(reason) => {
            let preview_slice = if buffer.len() as u64 > PREVIEW_TEXT_PREFIX_SIZE_LIMIT {
                &buffer[..PREVIEW_TEXT_PREFIX_SIZE_LIMIT as usize]
            } else {
                &buffer[..]
            };
            let truncated = buffer.len() as u64 > PREVIEW_TEXT_PREFIX_SIZE_LIMIT;
            let decoded_text = decode_file_preview_text(&file_name, preview_slice, truncated);
            let (content, is_text, content_encoding) = match decoded_text {
                Some(text) => (text, true, "utf8".to_string()),
                None => (
                    base64::engine::general_purpose::STANDARD.encode(preview_slice),
                    false,
                    "base64".to_string(),
                ),
            };
            Ok(ReadEditableFileResponse {
                path: request.path.clone(),
                name: file_name,
                content,
                size: buffer.len() as u64,
                is_text,
                content_encoding,
                truncated,
                editable: false,
                large_file_mode: false,
                read_only_reason: Some(reason),
                line_ending: TextLineEnding::Lf,
                has_bom: false,
                sha256: None,
                modified_ms,
            })
        }
    }
}

pub(crate) fn write_remote_file_blocking(
    request: WriteRemoteFileRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    cancel_flag: Arc<AtomicBool>,
    orphans: Option<&SftpOrphanContext>,
) -> Result<WriteFileResponse, RemoteFsError> {
    if request.connection.transport_mode == crate::models::SshTransportMode::SystemOpenSsh {
        return system_openssh_write_file(request, &cancel_flag);
    }
    // Write uses a dedicated connection (borrowing an idle interactive session
    // when available) so saving never blocks the shared browsing pool and
    // errors never evict healthy pooled browsing sessions.
    let none_orphans = SftpOrphanContext::none();
    write_remote_file_inner(
        request,
        pool,
        known_hosts,
        &cancel_flag,
        orphans.unwrap_or(&none_orphans),
    )
}

fn write_remote_file_inner(
    request: WriteRemoteFileRequest,
    pool: Option<&SftpPool>,
    known_hosts: Option<&Path>,
    cancel_flag: &AtomicBool,
    orphans: &SftpOrphanContext,
) -> Result<WriteFileResponse, RemoteFsError> {
    if request.content.len() as u64 > EDIT_REMOTE_FILE_SIZE_LIMIT {
        return Err(RemoteFsError::Other {
            message: format!(
                "remote file content exceeds editable size limit ({} bytes)",
                EDIT_REMOTE_FILE_SIZE_LIMIT
            ),
        });
    }
    let validated_path = validate_remote_path(&request.path, false)?;
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let (mut connected, reused) = checkout_or_connect_interactive_sftp(
        &request.connection,
        pool,
        known_hosts,
        cancel_flag,
        REMOTE_FILE_READ_CANCELLED_MESSAGE,
    )?;
    ensure_remote_file_read_not_cancelled(cancel_flag)?;

    // Probe the target before mutating anything; if a reused idle connection
    // went stale silently, reconnect cleanly once before writing.
    let mut existing_stat_result = {
        let guard = connected
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _transfer_timeout = TransferTimeoutGuard::new(&guard.session);
        guard.sftp.stat(Path::new(&validated_path))
    };
    if reused && !cancel_flag.load(AtomicOrdering::SeqCst) {
        if let Err(ref error) = existing_stat_result {
            let mapped = RemoteFsError::Other {
                message: format!("failed to inspect remote file before writing: {error}"),
            };
            if is_connection_error(&mapped) {
                drop(connected);
                connected = connect_dedicated_sftp_cancellable(
                    &request.connection,
                    known_hosts,
                    cancel_flag,
                    REMOTE_FILE_READ_CANCELLED_MESSAGE,
                )?;
                let guard = connected
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let _transfer_timeout = TransferTimeoutGuard::new(&guard.session);
                existing_stat_result = guard.sftp.stat(Path::new(&validated_path));
            }
        }
    }

    let result = write_remote_file_with_connection(
        &request,
        &validated_path,
        existing_stat_result,
        &connected,
        cancel_flag,
        orphans,
    );
    let conn_err = result.as_ref().is_err_and(is_connection_error);
    maybe_return_interactive_sftp(pool, &request.connection, connected, cancel_flag, conn_err);
    result
}

fn write_remote_file_with_connection(
    request: &WriteRemoteFileRequest,
    validated_path: &str,
    existing_stat_result: Result<FileStat, ssh2::Error>,
    connected: &Arc<std::sync::Mutex<crate::models::ConnectedSftp>>,
    cancel_flag: &AtomicBool,
    orphans: &SftpOrphanContext,
) -> Result<WriteFileResponse, RemoteFsError> {
    let connected = connected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _transfer_timeout = TransferTimeoutGuard::new(&connected.session);
    let remote_path = Path::new(validated_path);

    let existing_stat = match existing_stat_result {
        Ok(stat) => match kind_from_permissions(stat.perm) {
            RemoteFileKind::Directory => {
                return Err(RemoteFsError::Other {
                    message: "cannot write to a remote directory".to_string(),
                });
            }
            RemoteFileKind::File => Some(stat),
            _ => {
                return Err(RemoteFsError::Other {
                    message: "cannot write to a special remote file".to_string(),
                });
            }
        },
        Err(error) if is_remote_path_missing(&error) => None,
        Err(error) => {
            return Err(RemoteFsError::Other {
                message: format!("failed to inspect remote file before writing: {error}"),
            });
        }
    };

    if !request.force {
        if let Some(expected_sha256) = request.expected_sha256.as_deref() {
            match existing_stat.as_ref() {
                None => {
                    return Ok(WriteFileResponse {
                        status: "conflict".to_string(),
                        path: request.path.clone(),
                        size: 0,
                        sha256: String::new(),
                        modified_ms: None,
                    });
                }
                Some(stat) => {
                    ensure_remote_file_read_not_cancelled(cancel_flag)?;
                    if let (Some(expected_size), Some(actual_size)) =
                        (request.expected_size, stat.size)
                    {
                        if actual_size != expected_size {
                            return Ok(WriteFileResponse {
                                status: "conflict".to_string(),
                                path: request.path.clone(),
                                size: actual_size,
                                sha256: String::new(),
                                modified_ms: stat.mtime.map(|seconds| seconds.saturating_mul(1000)),
                            });
                        }
                    }
                    let remote_sha256 = if stat
                        .size
                        .is_some_and(|size| size >= REMOTE_EDIT_HASH_EXEC_THRESHOLD)
                    {
                        try_remote_file_sha256(&connected.session, validated_path, cancel_flag)?
                    } else {
                        None
                    };
                    let (current_sha256, fallback_size) = match remote_sha256 {
                        Some(sha256) => (sha256, stat.size.unwrap_or(0)),
                        None => {
                            let mut existing_file =
                                connected.sftp.open(remote_path).map_err(|error| {
                                    RemoteFsError::Other {
                                        message: format!(
                                            "failed to open remote file for conflict check: {error}"
                                        ),
                                    }
                                })?;
                            let mut existing_bytes = Vec::new();
                            copy_remote_file_read_with_cancellation(
                                &mut existing_file,
                                &mut existing_bytes,
                                Some(EDIT_REMOTE_FILE_SIZE_LIMIT + 1),
                                cancel_flag,
                            )
                            .map_err(|error| {
                                map_remote_file_read_io_error(
                                    error,
                                    cancel_flag,
                                    "failed to read remote file for conflict check",
                                )
                            })?;
                            let len = existing_bytes.len() as u64;
                            (compute_sha256_hex(&existing_bytes), len)
                        }
                    };
                    if current_sha256 != expected_sha256 {
                        return Ok(WriteFileResponse {
                            status: "conflict".to_string(),
                            path: request.path.clone(),
                            size: stat.size.unwrap_or(fallback_size),
                            sha256: current_sha256,
                            modified_ms: stat.mtime.map(|seconds| seconds.saturating_mul(1000)),
                        });
                    }
                }
            }
        }
    }

    let encoded =
        encode_editable_text_bytes(&request.content, request.line_ending, request.has_bom);
    if encoded.len() as u64 > EDIT_REMOTE_FILE_SIZE_LIMIT {
        return Err(RemoteFsError::Other {
            message: format!(
                "remote file content exceeds editable size limit ({} bytes)",
                EDIT_REMOTE_FILE_SIZE_LIMIT
            ),
        });
    }
    let new_sha256 = compute_sha256_hex(&encoded);

    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let write_target_path = match connected.sftp.lstat(remote_path) {
        Ok(stat) if kind_from_permissions(stat.perm) == RemoteFileKind::Symlink => connected
            .sftp
            .realpath(remote_path)
            .unwrap_or_else(|_| remote_path.to_path_buf()),
        _ => remote_path.to_path_buf(),
    };
    let final_mode = existing_stat
        .as_ref()
        .and_then(|stat| stat.perm)
        .map(|perm| perm & 0o777)
        .unwrap_or(0o644);
    let temp_path = unique_remote_hidden_path(&write_target_path, "edit");
    let temp_lease = orphans.track(&temp_path, SftpRemoteOrphanKind::File);
    let mut remote_file = match connected.sftp.open_mode(
        &temp_path,
        OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUSIVE,
        0o600,
        OpenType::File,
    ) {
        Ok(file) => file,
        Err(error) => {
            return Err(RemoteFsError::Other {
                message: format!("failed to open remote temp file for writing: {error}"),
            });
        }
    };

    let write_result: Result<(), RemoteFsError> = (|| {
        for chunk in encoded.chunks(64 * 1024) {
            ensure_remote_file_read_not_cancelled(cancel_flag)?;
            remote_file.write_all(chunk).map_err(|error| {
                map_remote_file_read_io_error(error, cancel_flag, "failed to write remote file")
            })?;
        }
        remote_file.flush().map_err(|error| {
            map_remote_file_read_io_error(error, cancel_flag, "failed to flush remote file")
        })?;
        Ok(())
    })();
    drop(remote_file);
    if let Err(error) = write_result {
        unlink_remote_temp_file(&connected.sftp, &temp_path, temp_lease);
        return Err(error);
    }
    if let Err(error) = ensure_remote_file_read_not_cancelled(cancel_flag) {
        unlink_remote_temp_file(&connected.sftp, &temp_path, temp_lease);
        return Err(error);
    }
    if let Err(error) = connected.sftp.setstat(
        &temp_path,
        FileStat {
            size: None,
            uid: None,
            gid: None,
            perm: Some(final_mode),
            atime: None,
            mtime: None,
        },
    ) {
        warn!(
            "failed to restore remote file mode on temp path={}: {error}",
            temp_path.display()
        );
    }
    if let Err(error) = finalize_remote_copy_staging(
        &connected.sftp,
        &temp_path,
        &write_target_path,
        true,
        false,
        orphans,
    ) {
        unlink_remote_temp_file(&connected.sftp, &temp_path, temp_lease);
        return Err(error);
    }
    temp_lease.mark_resolved();

    let updated_modified_ms = connected
        .sftp
        .stat(&write_target_path)
        .ok()
        .and_then(|stat| stat.mtime)
        .map(|seconds| seconds.saturating_mul(1000));

    Ok(WriteFileResponse {
        status: "saved".to_string(),
        path: request.path.clone(),
        size: encoded.len() as u64,
        sha256: new_sha256,
        modified_ms: updated_modified_ms,
    })
}

fn shell_single_quote_posix(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}

fn parse_sha256_hex_output(output: &str) -> Option<String> {
    let token = output.split_whitespace().next()?;
    if token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Some(token.to_ascii_lowercase())
    } else {
        None
    }
}

/// Computes SHA-256 on the remote host over the already-open SSH session so
/// saving multi-megabyte files avoids downloading the entire target just for
/// conflict detection. Returns `Ok(None)` when the server lacks exec/hash tools
/// so callers seamlessly fall back to streaming SFTP reads.
fn try_remote_file_sha256(
    session: &Session,
    remote_path: &str,
    cancel_flag: &AtomicBool,
) -> Result<Option<String>, RemoteFsError> {
    ensure_remote_file_read_not_cancelled(cancel_flag)?;
    let quoted = shell_single_quote_posix(remote_path);
    let command = format!(
        "if command -v sha256sum >/dev/null 2>&1; then sha256sum -- {quoted}; \
         elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- {quoted}; \
         elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r {quoted}; \
         else exit 127; fi"
    );
    match run_remote_exec(session, &command, cancel_flag) {
        Ok(output) => {
            ensure_remote_file_read_not_cancelled(cancel_flag)?;
            Ok(parse_sha256_hex_output(&output))
        }
        Err(_) => {
            ensure_remote_file_read_not_cancelled(cancel_flag)?;
            Ok(None)
        }
    }
}

pub(crate) fn decode_preview_text(buffer: &[u8], allow_incomplete_tail: bool) -> Option<String> {
    if buffer.starts_with(&[0xff, 0xfe]) || buffer.starts_with(&[0xfe, 0xff]) {
        if !allow_incomplete_tail && !(buffer.len() - 2).is_multiple_of(2) {
            return None;
        }
        let little_endian = buffer.starts_with(&[0xff, 0xfe]);
        let mut units = buffer[2..]
            .chunks_exact(2)
            .map(|chunk| {
                if little_endian {
                    u16::from_le_bytes([chunk[0], chunk[1]])
                } else {
                    u16::from_be_bytes([chunk[0], chunk[1]])
                }
            })
            .collect::<Vec<_>>();
        if allow_incomplete_tail
            && units
                .last()
                .is_some_and(|unit| matches!(unit, 0xd800..=0xdbff))
        {
            units.pop();
        }
        return String::from_utf16(&units).ok();
    }

    if buffer.contains(&0) {
        return None;
    }

    let text = match std::str::from_utf8(buffer) {
        Ok(text) => text,
        Err(error) if allow_incomplete_tail && error.error_len().is_none() => {
            std::str::from_utf8(&buffer[..error.valid_up_to()]).ok()?
        }
        Err(_) => return None,
    };
    let suspicious_controls = text
        .chars()
        .filter(|character| character.is_control() && !matches!(character, '\n' | '\r' | '\t'))
        .count();
    if suspicious_controls > (text.chars().count() / 50).max(1) {
        return None;
    }
    Some(text.to_string())
}

pub(crate) fn decode_file_preview_text(
    file_name: &str,
    buffer: &[u8],
    truncated: bool,
) -> Option<String> {
    let extension = Path::new(file_name)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if extension == "doc" {
        if truncated {
            return None;
        }
        return rwml::extract_text(buffer)
            .ok()
            .filter(|text| !text.trim().is_empty());
    }
    if preview_extension_requires_binary(file_name) {
        None
    } else {
        decode_preview_text(buffer, truncated)
    }
}

pub(crate) fn preview_extension_requires_complete_file(file_name: &str) -> bool {
    let extension = Path::new(file_name)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    matches!(
        extension.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "jfif"
            | "gif"
            | "webp"
            | "bmp"
            | "ico"
            | "avif"
            | "heic"
            | "heif"
            | "apng"
            | "tif"
            | "tiff"
            | "svg"
            | "mp3"
            | "wav"
            | "ogg"
            | "oga"
            | "flac"
            | "m4a"
            | "aac"
            | "opus"
            | "aif"
            | "aiff"
            | "caf"
            | "mp4"
            | "webm"
            | "ogv"
            | "mov"
            | "m4v"
            | "mpg"
            | "mpeg"
            | "mkv"
            | "pdf"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "zip"
            | "doc"
            | "docx"
            | "xlsx"
            | "pptx"
    )
}

pub(crate) fn preview_extension_requires_binary(file_name: &str) -> bool {
    let extension = Path::new(file_name)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    matches!(
        extension.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "jfif"
            | "gif"
            | "webp"
            | "bmp"
            | "ico"
            | "avif"
            | "heic"
            | "heif"
            | "apng"
            | "tif"
            | "tiff"
            | "svg"
            | "mp3"
            | "wav"
            | "ogg"
            | "oga"
            | "flac"
            | "m4a"
            | "aac"
            | "opus"
            | "aif"
            | "aiff"
            | "caf"
            | "mp4"
            | "webm"
            | "ogv"
            | "mov"
            | "m4v"
            | "mpg"
            | "mpeg"
            | "mkv"
            | "pdf"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "zip"
            | "gz"
            | "tgz"
            | "tar"
            | "bz2"
            | "xz"
            | "7z"
            | "rar"
            | "doc"
            | "docx"
            | "xls"
            | "xlsx"
            | "ppt"
            | "pptx"
    )
}

fn cleanup_stale_open_temp_files(open_root: &Path) {
    cleanup_stale_open_temp_files_with_budget(open_root, OPEN_TEMP_MAX_TOTAL_BYTES);
}

fn cleanup_stale_open_temp_files_with_budget(open_root: &Path, max_total_bytes: u64) {
    let cutoff = SystemTime::now()
        .checked_sub(OPEN_TEMP_RETENTION)
        .unwrap_or(SystemTime::UNIX_EPOCH);

    let Ok(entries) = fs::read_dir(open_root) else {
        return;
    };

    let mut retained: Vec<(PathBuf, bool, SystemTime, u64)> = Vec::new();
    let mut total_bytes = 0_u64;

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };

        let is_dir = metadata.is_dir();
        let (latest_modified, entry_bytes) = if is_dir {
            // Editors can update a file without changing its parent directory's
            // timestamp. Retention and budget eviction follow the latest edit.
            let Ok(children) = fs::read_dir(&path) else {
                continue;
            };
            let mut latest = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let mut bytes = 0_u64;
            for child in children.flatten() {
                if let Ok(child_meta) = child.metadata() {
                    if let Ok(modified) = child_meta.modified() {
                        if modified > latest {
                            latest = modified;
                        }
                    }
                    if child_meta.is_file() {
                        bytes = bytes.saturating_add(child_meta.len());
                    }
                }
            }
            (latest, bytes)
        } else {
            (
                metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                metadata.len(),
            )
        };

        if latest_modified <= cutoff {
            let removal_result = if is_dir {
                fs::remove_dir_all(&path)
            } else {
                fs::remove_file(&path)
            };
            if let Err(error) = removal_result {
                warn!(
                    "failed to clean stale temp open file path={}: {error}",
                    path.display()
                );
            }
            continue;
        }

        total_bytes = total_bytes.saturating_add(entry_bytes);
        retained.push((path, is_dir, latest_modified, entry_bytes));
    }

    if total_bytes <= max_total_bytes {
        return;
    }

    retained.sort_by_key(|(_, _, modified, _)| *modified);
    for (path, is_dir, _, entry_bytes) in retained {
        if total_bytes <= max_total_bytes {
            break;
        }
        let removal_result = if is_dir {
            fs::remove_dir_all(&path)
        } else {
            fs::remove_file(&path)
        };
        match removal_result {
            Ok(()) => {
                total_bytes = total_bytes.saturating_sub(entry_bytes);
            }
            Err(error) => {
                warn!(
                    "failed to evict over-budget temp open file path={}: {error}",
                    path.display()
                );
            }
        }
    }
}

const DIRECTORY_READ_EAGAIN_BACKOFF: Duration = Duration::from_millis(5);

// Phase 1 of directory listing: runs entirely under the caller-held
// connection lock and performs only SFTP work (readdir, filter, sort). Owner
// and group names are left unresolved here; see list_remote_directory_inner.
enum RemoteDirectoryRead {
    Entry(PathBuf, FileStat),
    End,
    Retry,
}

fn collect_remote_directory_entries<F>(
    directory: &Path,
    superseded: &AtomicBool,
    mut read_next: F,
) -> Result<Vec<(PathBuf, FileStat)>, RemoteFsError>
where
    F: FnMut() -> Result<RemoteDirectoryRead, RemoteFsError>,
{
    let mut entries = Vec::new();
    loop {
        ensure_directory_request_current(superseded)?;
        let next = read_next()?;
        // File::readdir may block on an SFTP round-trip. Re-check immediately
        // after it returns so a superseded request never asks for another
        // entry while still holding the pooled connection mutex.
        ensure_directory_request_current(superseded)?;
        match next {
            RemoteDirectoryRead::Entry(filename, stat) => {
                let Some(name) = validate_remote_child_name(&filename)? else {
                    continue;
                };
                if entries.len() >= MAX_REMOTE_DIRECTORY_ENTRIES {
                    return Err(RemoteFsError::Other {
                        message: format!(
                            "remote directory exceeds the maximum supported entry count of {MAX_REMOTE_DIRECTORY_ENTRIES}"
                        ),
                    });
                }
                entries.push((remote_join(directory, &name), stat));
            }
            RemoteDirectoryRead::End => break,
            RemoteDirectoryRead::Retry => {
                thread::sleep(DIRECTORY_READ_EAGAIN_BACKOFF);
                ensure_directory_request_current(superseded)?;
            }
        }
    }
    Ok(entries)
}

fn list_remote_directory_from_sftp(
    sftp: &Sftp,
    requested_path: Option<&str>,
    superseded: &AtomicBool,
) -> Result<RemoteDirectoryListing, RemoteFsError> {
    ensure_directory_request_current(superseded)?;
    let requested_path = requested_path.unwrap_or(".");
    let resolved_path =
        sftp.realpath(Path::new(requested_path))
            .map_err(|error| RemoteFsError::Other {
                message: format!("failed to resolve remote path {requested_path}: {error}"),
            })?;
    ensure_directory_request_current(superseded)?;

    let mut directory = sftp
        .opendir(&resolved_path)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to list remote directory: {error}"),
        })?;
    ensure_directory_request_current(superseded)?;
    let mut entries = collect_remote_directory_entries(&resolved_path, superseded, || {
        match directory.readdir() {
            Ok((filename, stat)) => Ok(RemoteDirectoryRead::Entry(filename, stat)),
            Err(error) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_FILE) => {
                Ok(RemoteDirectoryRead::End)
            }
            Err(error) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_EAGAIN) => {
                Ok(RemoteDirectoryRead::Retry)
            }
            Err(error) => Err(RemoteFsError::Other {
                message: format!("failed to list remote directory: {error}"),
            }),
        }
    })?
    .into_iter()
    .map(|(path, stat)| map_remote_file(path, stat))
    .collect::<Vec<_>>();

    ensure_directory_request_current(superseded)?;
    entries.sort_by(sort_remote_entries);

    let current_path = path_to_string(&resolved_path);
    let parent_path = resolved_path.parent().and_then(|parent| {
        let next_parent = path_to_string(parent);
        if next_parent == current_path {
            None
        } else {
            Some(next_parent)
        }
    });

    Ok(RemoteDirectoryListing {
        path: current_path,
        parent_path,
        entries,
    })
}

fn lookup_cached_identity_names(
    scope: &str,
    cache: Option<&RemoteIdentityCache>,
    ids: &HashSet<u32>,
    kind: RemoteIdentityKind,
) -> (HashMap<u32, String>, Vec<u32>) {
    if ids.is_empty() {
        return (HashMap::new(), Vec::new());
    }

    let ids_vec: Vec<u32> = ids.iter().copied().collect();

    if let Some(cache) = cache {
        cache.resolve_names(scope, &ids_vec, kind)
    } else {
        (HashMap::new(), ids_vec)
    }
}

// Resolves user and group names in a single remote exec (one channel, one
// remote shell) instead of one exec per kind. Ids that come back without a
// name — and all requested ids when the exec fails — are cached as unresolved
// so the next listing does not pay for the lookup again.
fn resolve_missing_identity_names(
    scope: &str,
    session: &Session,
    cache: Option<&RemoteIdentityCache>,
    missing_owner_ids: &[u32],
    missing_group_ids: &[u32],
    owner_names: &mut HashMap<u32, String>,
    group_names: &mut HashMap<u32, String>,
    superseded: &AtomicBool,
    allow_transport_retry: bool,
) -> Result<bool, RemoteFsError> {
    if missing_owner_ids.is_empty() && missing_group_ids.is_empty() {
        return Ok(true);
    }

    let mut sorted_owner_ids = missing_owner_ids.to_vec();
    sorted_owner_ids.sort_unstable();
    sorted_owner_ids.truncate(MAX_REMOTE_IDENTITY_LOOKUP_IDS);
    let mut sorted_group_ids = missing_group_ids.to_vec();
    sorted_group_ids.sort_unstable();
    sorted_group_ids.truncate(MAX_REMOTE_IDENTITY_LOOKUP_IDS);

    let command = build_remote_identity_lookup_command(&sorted_owner_ids, &sorted_group_ids);
    match run_remote_exec(session, &command, superseded) {
        Ok(output) => {
            ensure_directory_request_current(superseded)?;
            let (resolved_owners, resolved_groups) = parse_identity_lookup_output(&output);
            if let Some(cache) = cache {
                for (id, name) in &resolved_owners {
                    cache.insert(scope, *id, RemoteIdentityKind::User, name.clone());
                }
                for (id, name) in &resolved_groups {
                    cache.insert(scope, *id, RemoteIdentityKind::Group, name.clone());
                }
                for id in &sorted_owner_ids {
                    if !resolved_owners.contains_key(id) {
                        cache.insert_unresolved(scope, *id, RemoteIdentityKind::User);
                    }
                }
                for id in &sorted_group_ids {
                    if !resolved_groups.contains_key(id) {
                        cache.insert_unresolved(scope, *id, RemoteIdentityKind::Group);
                    }
                }
            }
            owner_names.extend(resolved_owners);
            group_names.extend(resolved_groups);
            Ok(true)
        }
        Err(error) => {
            // Supersession is an expected control-flow exit, not an identity
            // lookup failure. Never poison the negative cache or emit a warning
            // for a request the pane no longer wants.
            ensure_directory_request_current(superseded)?;
            if allow_transport_retry && is_connection_error(&error) {
                return Ok(false);
            }
            if let Some(cache) = cache {
                for id in &sorted_owner_ids {
                    cache.insert_unresolved(scope, *id, RemoteIdentityKind::User);
                }
                for id in &sorted_group_ids {
                    cache.insert_unresolved(scope, *id, RemoteIdentityKind::Group);
                }
            }
            warn!("failed to resolve remote identity names: {error:?}");
            Ok(true)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum RemoteIdentityKind {
    User,
    Group,
}

// Parses lines of `u\tid\tname` / `g\tid\tname` emitted by the lookup command.
fn parse_identity_lookup_output(output: &str) -> (HashMap<u32, String>, HashMap<u32, String>) {
    let mut owners = HashMap::new();
    let mut groups = HashMap::new();
    for line in output.lines() {
        let mut parts = line.splitn(3, '\t');
        let (Some(kind_tag), Some(id_text), Some(name)) =
            (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let Ok(id) = id_text.trim().parse::<u32>() else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        match kind_tag {
            "u" => {
                owners.insert(id, name.to_string());
            }
            "g" => {
                groups.insert(id, name.to_string());
            }
            _ => {}
        }
    }
    (owners, groups)
}

const MAX_REMOTE_IDENTITY_LOOKUP_IDS: usize = 256;

fn build_remote_identity_lookup_command(owner_ids: &[u32], group_ids: &[u32]) -> String {
    // One non-login `sh -c` for both databases (avoiding login profiles that
    // may print banners or trigger interactive prompts): when `getent` is
    // absent, invoke python3/python once per database instead of forking one
    // interpreter per id.
    let mut script = String::from(
        "lookup_ids() {\n\
         db=\"$1\"; py_module=\"$2\"; py_lookup=\"$3\"; py_field=\"$4\"; tag=\"$5\"; shift 5;\n\
         if command -v getent >/dev/null 2>&1; then\n\
         getent \"$db\" \"$@\" 2>/dev/null | while IFS=: read -r name _ id _; do\n\
         if [ -n \"$name\" ] && [ -n \"$id\" ]; then printf \"%s\\t%s\\t%s\\n\" \"$tag\" \"$id\" \"$name\"; fi;\n\
         done;\n\
         true;\n\
         elif command -v python3 >/dev/null 2>&1; then\n\
         python3 -c \"import $py_module,sys\ntag=sys.argv[1]\nfor raw in sys.argv[2:]:\n try:\n  sys.stdout.write(tag+chr(9)+raw+chr(9)+str(getattr($py_module.$py_lookup(int(raw)),\\\"$py_field\\\"))+chr(10))\n except Exception:\n  pass\" \"$tag\" \"$@\" 2>/dev/null;\n\
         elif command -v python >/dev/null 2>&1; then\n\
         python -c \"import $py_module,sys\ntag=sys.argv[1]\nfor raw in sys.argv[2:]:\n try:\n  sys.stdout.write(tag+chr(9)+raw+chr(9)+str(getattr($py_module.$py_lookup(int(raw)),\\\"$py_field\\\"))+chr(10))\n except Exception:\n  pass\" \"$tag\" \"$@\" 2>/dev/null;\n\
         fi;\n\
         }",
    );

    // Space-separated: POSIX `for id in ...` splits on IFS (spaces), not commas.
    let owner_ids_text = owner_ids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(" ");
    let group_ids_text = group_ids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(" ");

    if !owner_ids.is_empty() {
        script.push_str(&format!(
            "\nlookup_ids passwd pwd getpwuid pw_name u {owner_ids_text};"
        ));
    }
    if !group_ids.is_empty() {
        script.push_str(&format!(
            "\nlookup_ids group grp getgrgid gr_name g {group_ids_text};"
        ));
    }

    format!("sh -c '{script}'")
}

const REMOTE_EXEC_RETRY_INTERVAL: Duration = Duration::from_millis(10);
const REMOTE_EXEC_READ_BUFFER_SIZE: usize = 8 * 1024;
const MAX_REMOTE_EXEC_OUTPUT_BYTES: usize = 64 * 1024;

struct SessionBlockingModeGuard<'a> {
    session: &'a Session,
    was_blocking: bool,
}

impl<'a> SessionBlockingModeGuard<'a> {
    fn restore_on_drop(session: &'a Session, was_blocking: bool) -> Self {
        Self {
            session,
            was_blocking,
        }
    }
}

impl Drop for SessionBlockingModeGuard<'_> {
    fn drop(&mut self) {
        self.session.set_blocking(self.was_blocking);
    }
}

enum RemoteExecReadStep {
    Data(Vec<u8>),
    Pending,
    End,
}

fn read_remote_exec_step<R: Read>(reader: &mut R) -> std::io::Result<RemoteExecReadStep> {
    let mut buffer = [0_u8; REMOTE_EXEC_READ_BUFFER_SIZE];
    match reader.read(&mut buffer) {
        Ok(0) => Ok(RemoteExecReadStep::End),
        Ok(read) => Ok(RemoteExecReadStep::Data(buffer[..read].to_vec())),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::WouldBlock
                    | std::io::ErrorKind::Interrupted
                    | std::io::ErrorKind::TimedOut
            ) =>
        {
            Ok(RemoteExecReadStep::Pending)
        }
        Err(error) => Err(error),
    }
}

fn remote_exec_timeout(session: &Session) -> Option<Duration> {
    let timeout_ms = session.timeout();
    (timeout_ms > 0).then(|| Duration::from_millis(u64::from(timeout_ms)))
}

fn remote_exec_timed_out(since: Instant, timeout: Option<Duration>) -> bool {
    timeout.is_some_and(|timeout| since.elapsed() >= timeout)
}

fn wait_for_remote_exec_retry(superseded: &AtomicBool) -> Result<(), RemoteFsError> {
    ensure_directory_request_current(superseded)?;
    thread::sleep(REMOTE_EXEC_RETRY_INTERVAL);
    ensure_directory_request_current(superseded)
}

fn run_remote_exec_ssh_operation<T, F>(
    superseded: &AtomicBool,
    timeout: Option<Duration>,
    error_context: &str,
    mut operation: F,
) -> Result<T, RemoteFsError>
where
    F: FnMut() -> Result<T, ssh2::Error>,
{
    let started_at = Instant::now();
    loop {
        ensure_directory_request_current(superseded)?;
        match operation() {
            Ok(result) => {
                ensure_directory_request_current(superseded)?;
                return Ok(result);
            }
            Err(error) if error.code() == ErrorCode::Session(LIBSSH2_ERROR_EAGAIN) => {
                ensure_directory_request_current(superseded)?;
                if remote_exec_timed_out(started_at, timeout) {
                    return Err(RemoteFsError::Other {
                        message: format!("{error_context}: operation timed out"),
                    });
                }
                wait_for_remote_exec_retry(superseded)?;
            }
            Err(error) => {
                ensure_directory_request_current(superseded)?;
                return Err(RemoteFsError::Other {
                    message: format!("{error_context}: {error}"),
                });
            }
        }
    }
}

fn collect_remote_exec_output<FO, FE, W>(
    superseded: &AtomicBool,
    timeout: Option<Duration>,
    mut stdout_read: FO,
    mut stderr_read: FE,
    mut wait: W,
) -> Result<(Vec<u8>, Vec<u8>), RemoteFsError>
where
    FO: FnMut() -> Result<RemoteExecReadStep, RemoteFsError>,
    FE: FnMut() -> Result<RemoteExecReadStep, RemoteFsError>,
    W: FnMut() -> Result<(), RemoteFsError>,
{
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut stdout_done = false;
    let mut stderr_done = false;
    let mut last_progress_at = Instant::now();

    while !stdout_done || !stderr_done {
        let mut progressed = false;
        if !stdout_done {
            ensure_directory_request_current(superseded)?;
            let step = stdout_read()?;
            ensure_directory_request_current(superseded)?;
            match step {
                RemoteExecReadStep::Data(bytes) => {
                    if stdout.len().saturating_add(bytes.len()) > MAX_REMOTE_EXEC_OUTPUT_BYTES {
                        return Err(RemoteFsError::Other {
                            message: format!(
                                "remote lookup stdout exceeded limit of {MAX_REMOTE_EXEC_OUTPUT_BYTES} bytes"
                            ),
                        });
                    }
                    stdout.extend_from_slice(&bytes);
                    progressed = true;
                }
                RemoteExecReadStep::Pending => {}
                RemoteExecReadStep::End => stdout_done = true,
            }
        }
        if !stderr_done {
            ensure_directory_request_current(superseded)?;
            let step = stderr_read()?;
            ensure_directory_request_current(superseded)?;
            match step {
                RemoteExecReadStep::Data(bytes) => {
                    if stderr.len().saturating_add(bytes.len()) > MAX_REMOTE_EXEC_OUTPUT_BYTES {
                        return Err(RemoteFsError::Other {
                            message: format!(
                                "remote lookup stderr exceeded limit of {MAX_REMOTE_EXEC_OUTPUT_BYTES} bytes"
                            ),
                        });
                    }
                    stderr.extend_from_slice(&bytes);
                    progressed = true;
                }
                RemoteExecReadStep::Pending => {}
                RemoteExecReadStep::End => stderr_done = true,
            }
        }

        if progressed {
            last_progress_at = Instant::now();
        } else if !stdout_done || !stderr_done {
            if remote_exec_timed_out(last_progress_at, timeout) {
                return Err(RemoteFsError::Other {
                    message: "failed to read remote lookup output: operation timed out".to_string(),
                });
            }
            wait()?;
        }
    }

    Ok((stdout, stderr))
}

fn run_remote_exec(
    session: &Session,
    command: &str,
    superseded: &AtomicBool,
) -> Result<String, RemoteFsError> {
    ensure_directory_request_current(superseded)?;
    let timeout = remote_exec_timeout(session);
    // The dedicated ConnectedSftp mutex is held by the caller, so temporarily
    // switching this session cannot affect another operation. Nonblocking
    // calls let us observe pane supersession between network steps.
    let was_blocking = session.is_blocking();
    session.set_blocking(false);
    let channel_result = run_remote_exec_ssh_operation(
        superseded,
        timeout,
        "failed to open remote exec channel",
        || session.channel_session(),
    );
    let mut channel = match channel_result {
        Ok(channel) => channel,
        Err(error) => {
            session.set_blocking(was_blocking);
            return Err(error);
        }
    };
    // Declared after `channel` on purpose: Rust drops locals in reverse order,
    // so the session returns to blocking mode before Channel::drop attempts
    // libssh2_channel_free on every success/error/cancellation path.
    let _blocking_mode = SessionBlockingModeGuard::restore_on_drop(session, was_blocking);
    run_remote_exec_ssh_operation(
        superseded,
        timeout,
        "failed to execute remote lookup command",
        || crate::execution::start_ssh_exec_channel(&mut channel, command),
    )?;

    let mut stderr_stream = channel.stderr();
    let (output, stderr) = collect_remote_exec_output(
        superseded,
        timeout,
        || {
            read_remote_exec_step(&mut channel).map_err(|error| RemoteFsError::Other {
                message: format!("failed to read remote lookup output: {error}"),
            })
        },
        || match read_remote_exec_step(&mut stderr_stream) {
            Ok(step) => Ok(step),
            // Stderr collection was best-effort before this path became
            // cancellable; preserve that fallback for normal lookup failures.
            Err(_) => Ok(RemoteExecReadStep::End),
        },
        || wait_for_remote_exec_retry(superseded),
    )?;

    run_remote_exec_ssh_operation(
        superseded,
        timeout,
        "failed to close remote lookup channel",
        || channel.wait_close(),
    )?;
    ensure_directory_request_current(superseded)?;
    let exit_status = channel
        .exit_status()
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to read remote lookup exit status: {error}"),
        })?;
    ensure_directory_request_current(superseded)?;

    let output = String::from_utf8(output).map_err(|_| RemoteFsError::Other {
        message: "failed to read remote lookup output: stream did not contain valid UTF-8"
            .to_string(),
    })?;
    let stderr = String::from_utf8_lossy(&stderr);

    if exit_status != 0 {
        let stderr = stderr.trim();
        let details = if stderr.is_empty() {
            "no stderr output".to_string()
        } else {
            stderr.to_string()
        };
        return Err(RemoteFsError::Other {
            message: format!(
                "remote lookup command failed with exit status {exit_status}: {details}"
            ),
        });
    }

    Ok(output)
}

fn validate_remote_name(name: &str) -> Result<(), RemoteFsError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(RemoteFsError::Other {
            message: "name is required".to_string(),
        });
    }
    if trimmed == "." || trimmed == ".." {
        return Err(RemoteFsError::Other {
            message: "'.' and '..' are not valid file names".to_string(),
        });
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err(RemoteFsError::Other {
            message: "file name must not include path separators".to_string(),
        });
    }
    Ok(())
}

fn remote_path_exists(sftp: &Sftp, path: &Path) -> bool {
    sftp.lstat(path).is_ok()
}

struct RemoteDirectoryCache {
    known: HashSet<PathBuf>,
}

impl RemoteDirectoryCache {
    fn new(known_directory: &Path) -> Self {
        Self {
            known: HashSet::from([known_directory.to_path_buf()]),
        }
    }

    fn ensure(&mut self, sftp: &Sftp, path: &Path) -> Result<(), RemoteFsError> {
        self.ensure_with(path, |path| ensure_remote_directory(sftp, path))
    }

    fn ensure_no_symlink(&mut self, sftp: &Sftp, path: &Path) -> Result<(), RemoteFsError> {
        self.ensure_with(path, |path| ensure_remote_directory_no_symlink(sftp, path))
    }

    fn ensure_with<F>(&mut self, path: &Path, ensure: F) -> Result<(), RemoteFsError>
    where
        F: FnOnce(&Path) -> Result<(), RemoteFsError>,
    {
        if self.known.contains(path) {
            return Ok(());
        }
        ensure(path)?;
        self.known.insert(path.to_path_buf());
        Ok(())
    }

    fn forget_tree(&mut self, root: &Path) {
        self.known.retain(|path| !path.starts_with(root));
    }
}

fn ensure_remote_directory(sftp: &Sftp, path: &Path) -> Result<(), RemoteFsError> {
    let path_string = path_to_string(path);
    if path_string.is_empty() || path == Path::new(".") || path == Path::new("/") {
        return Ok(());
    }

    if let Ok(stat) = sftp.stat(path) {
        match kind_from_permissions(stat.perm) {
            RemoteFileKind::Directory => return Ok(()),
            _ => {
                return Err(RemoteFsError::Other {
                    message: format!(
                        "remote path exists but is not a directory: {}",
                        path_to_string(path)
                    ),
                })
            }
        }
    }

    if let Some(parent) = path.parent() {
        let parent_string = path_to_string(parent);
        if parent_string != path_string {
            ensure_remote_directory(sftp, parent)?;
        }
    }

    match sftp.mkdir(path, 0o755) {
        Ok(()) => Ok(()),
        Err(error) if remote_path_exists(sftp, path) => match sftp.stat(path) {
            Ok(stat) if kind_from_permissions(stat.perm) == RemoteFileKind::Directory => Ok(()),
            Ok(_) => Err(RemoteFsError::Other {
                message: format!(
                    "remote path exists but is not a directory: {}",
                    path_to_string(path)
                ),
            }),
            Err(_) => Err(RemoteFsError::Other {
                message: format!("failed to create remote directory: {error}"),
            }),
        },
        Err(error) => Err(RemoteFsError::Other {
            message: format!("failed to create remote directory: {error}"),
        }),
    }
}

/// Ensures `path` exists as a real remote directory (using `lstat`), refusing
/// to merge into an existing symlink so recursive directory uploads cannot
/// write outside the destination subtree.
fn ensure_remote_directory_no_symlink(sftp: &Sftp, path: &Path) -> Result<(), RemoteFsError> {
    let path_string = path_to_string(path);
    if path_string.is_empty() || path == Path::new(".") || path == Path::new("/") {
        return Ok(());
    }

    match sftp.lstat(path) {
        Ok(stat) => match kind_from_permissions(stat.perm) {
            RemoteFileKind::Directory => return Ok(()),
            RemoteFileKind::Symlink => {
                return Err(RemoteFsError::Other {
                    message: format!(
                        "remote path is a symlink; refusing to merge directory into symlink: {}",
                        path_to_string(path)
                    ),
                });
            }
            _ => {
                return Err(RemoteFsError::Other {
                    message: format!(
                        "remote path exists but is not a directory: {}",
                        path_to_string(path)
                    ),
                });
            }
        },
        Err(error) if is_remote_path_missing(&error) => {}
        Err(error) => {
            return Err(RemoteFsError::Other {
                message: format!("failed to inspect remote directory: {error}"),
            });
        }
    }

    match sftp.mkdir(path, 0o755) {
        Ok(()) => Ok(()),
        Err(error) => match sftp.lstat(path) {
            Ok(stat) if kind_from_permissions(stat.perm) == RemoteFileKind::Directory => Ok(()),
            Ok(stat) if kind_from_permissions(stat.perm) == RemoteFileKind::Symlink => {
                Err(RemoteFsError::Other {
                    message: format!(
                        "remote path is a symlink; refusing to merge directory into symlink: {}",
                        path_to_string(path)
                    ),
                })
            }
            Ok(_) => Err(RemoteFsError::Other {
                message: format!(
                    "remote path exists but is not a directory: {}",
                    path_to_string(path)
                ),
            }),
            Err(_) => Err(RemoteFsError::Other {
                message: format!("failed to create remote directory: {error}"),
            }),
        },
    }
}

fn ensure_remote_recursion_depth(depth: u32) -> Result<(), RemoteFsError> {
    if depth > MAX_REMOTE_RECURSION_DEPTH {
        return Err(RemoteFsError::Other { message: format!(
            "remote directory nesting exceeds the supported depth of {MAX_REMOTE_RECURSION_DEPTH} levels"
        ) });
    }
    Ok(())
}

fn delete_remote_path_recursive(
    sftp: &Sftp,
    path: &Path,
    known_stat: Option<FileStat>,
    progress: &mut DeleteProgressTracker,
    depth: u32,
) -> Result<(), RemoteFsError> {
    progress
        .ensure_not_cancelled()
        .map_err(|message| RemoteFsError::Other { message })?;
    ensure_remote_recursion_depth(depth)?;
    let stat = match known_stat {
        Some(stat) if stat.perm.is_some() => stat,
        _ => sftp.lstat(path).map_err(|error| RemoteFsError::Other {
            message: format!("failed to inspect remote path: {error}"),
        })?,
    };

    match kind_from_permissions(stat.perm) {
        RemoteFileKind::Directory => {
            let entries = safe_readdir_entries(sftp, path)?;
            // Count the listing's children as discovered in one shot.
            progress.add_steps(
                entries
                    .iter()
                    .filter(|(child_path, _)| !should_skip_remote_child(child_path))
                    .count() as u64,
            );
            for (child_path, child_stat) in entries {
                progress
                    .ensure_not_cancelled()
                    .map_err(|message| RemoteFsError::Other { message })?;
                if should_skip_remote_child(&child_path) {
                    continue;
                }
                delete_remote_path_recursive(
                    sftp,
                    &child_path,
                    Some(child_stat),
                    progress,
                    depth + 1,
                )?;
            }
            progress
                .ensure_not_cancelled()
                .map_err(|message| RemoteFsError::Other { message })?;
            progress
                .set_current_path(Some(path_to_string(path)))
                .map_err(|message| RemoteFsError::Other { message })?;
            sftp.rmdir(path).map_err(|error| RemoteFsError::Other {
                message: format!("failed to remove remote directory: {error}"),
            })?;
            progress
                .finish_step()
                .map_err(|message| RemoteFsError::Other { message })
        }
        _ => {
            progress
                .ensure_not_cancelled()
                .map_err(|message| RemoteFsError::Other { message })?;
            progress
                .set_current_path(Some(path_to_string(path)))
                .map_err(|message| RemoteFsError::Other { message })?;
            sftp.unlink(path).map_err(|error| RemoteFsError::Other {
                message: format!("failed to remove remote file: {error}"),
            })?;
            progress
                .finish_step()
                .map_err(|message| RemoteFsError::Other { message })
        }
    }
}

fn should_skip_remote_child(path: &Path) -> bool {
    matches!(
        path.file_name().and_then(|value| value.to_str()),
        Some(".") | Some("..")
    )
}

#[allow(clippy::too_many_arguments)]
fn copy_remote_entry_to_path(
    sftp: &Sftp,
    source_path: &Path,
    destination_path: &Path,
    source_stat: FileStat,
    depth: u32,
    cancel_flag: &Arc<AtomicBool>,
    scan_stats: &mut RemoteCopyScanStats,
    transfer_buffer: &mut [u8],
    deferred_dir_perms: &mut Vec<(PathBuf, FileStat)>,
    known_remote_directories: &mut RemoteDirectoryCache,
    orphans: &SftpOrphanContext,
) -> Result<(), RemoteFsError> {
    ensure_remote_recursion_depth(depth)?;
    let kind = kind_from_permissions(source_stat.perm);
    scan_stats.total_steps += 1;
    if kind != RemoteFileKind::Directory {
        scan_stats.total_files += 1;
    }
    if kind == RemoteFileKind::File {
        scan_stats.total_bytes += source_stat.size.unwrap_or(0);
    }
    match kind {
        RemoteFileKind::Directory => {
            if destination_path.starts_with(source_path) {
                return Err(RemoteFsError::Other {
                    message: "cannot paste a directory into itself".to_string(),
                });
            }

            let working_mode = (source_stat.perm.unwrap_or(0o755) & 0o777) | 0o700;
            sftp.mkdir(destination_path, working_mode as i32)
                .map_err(|error| RemoteFsError::Other {
                    message: format!("failed to create remote copy directory: {error}"),
                })?;
            known_remote_directories
                .known
                .insert(destination_path.to_path_buf());
            let entries = safe_readdir_entries(sftp, source_path)?;
            for (child_path, child_stat) in entries {
                if cancel_flag.load(AtomicOrdering::SeqCst) {
                    return Err(RemoteFsError::Other {
                        message: "remote copy cancelled".to_string(),
                    });
                }
                if should_skip_remote_child(&child_path) {
                    continue;
                }
                let child_name = child_path.file_name().ok_or_else(|| RemoteFsError::Other {
                    message: "invalid child path while copying directory".to_string(),
                })?;
                copy_remote_entry_to_path(
                    sftp,
                    &child_path,
                    &remote_join(destination_path, &child_name.to_string_lossy()),
                    child_stat,
                    depth + 1,
                    cancel_flag,
                    scan_stats,
                    transfer_buffer,
                    deferred_dir_perms,
                    known_remote_directories,
                    orphans,
                )?;
            }
            deferred_dir_perms.push((destination_path.to_path_buf(), source_stat));
            Ok(())
        }
        RemoteFileKind::Symlink => {
            let target = sftp
                .readlink(source_path)
                .map_err(|error| RemoteFsError::Other {
                    message: format!("failed to read remote symlink: {error}"),
                })?;
            sftp.symlink(&target, destination_path)
                .map_err(|error| RemoteFsError::Other {
                    message: format!("failed to copy remote symlink: {error}"),
                })
        }
        _ => copy_remote_file(
            sftp,
            source_path,
            destination_path,
            &source_stat,
            cancel_flag,
            transfer_buffer,
            known_remote_directories,
            orphans,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn copy_remote_file(
    sftp: &Sftp,
    source_path: &Path,
    destination_path: &Path,
    source_stat: &FileStat,
    cancel_flag: &Arc<AtomicBool>,
    transfer_buffer: &mut [u8],
    known_remote_directories: &mut RemoteDirectoryCache,
    orphans: &SftpOrphanContext,
) -> Result<(), RemoteFsError> {
    if let Some(parent) = destination_path.parent() {
        known_remote_directories.ensure(sftp, parent)?;
    }

    // Stage through a private hidden temp file next to the destination so
    // cancellation, I/O failure, or size verification mismatch never leaves
    // a corrupt partial file under the final name.
    let temp_path = remote_copy_staging_path(destination_path);
    let temp_lease = orphans.track(&temp_path, SftpRemoteOrphanKind::File);
    let mut created_temp = false;
    let copy_result = (|| -> Result<(), RemoteFsError> {
        let mut source = sftp
            .open(source_path)
            .map_err(|error| RemoteFsError::Other {
                message: format!("failed to open remote source file: {error}"),
            })?;
        let mut destination = sftp
            .open_mode(
                &temp_path,
                OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::TRUNCATE | OpenFlags::EXCLUSIVE,
                0o600,
                OpenType::File,
            )
            .map_err(|error| RemoteFsError::Other {
                message: format!("failed to create remote copy temp file: {error}"),
            })?;
        created_temp = true;
        loop {
            if cancel_flag.load(AtomicOrdering::SeqCst) {
                return Err(RemoteFsError::Other {
                    message: "remote copy cancelled".to_string(),
                });
            }
            let read = match transfer_chunk(&mut source, &mut destination, transfer_buffer) {
                Ok(read) => read,
                Err(TransferChunkError::Read(error)) => {
                    return Err(RemoteFsError::Other {
                        message: format!("failed to read remote source file: {error}"),
                    });
                }
                Err(TransferChunkError::Write(error)) => {
                    return Err(RemoteFsError::Other {
                        message: format!("failed to copy remote file data: {error}"),
                    });
                }
            };
            if read == 0 {
                break;
            }
        }
        destination.flush().map_err(|error| RemoteFsError::Other {
            message: format!("failed to flush remote copy: {error}"),
        })?;
        drop(destination);

        if let Some(expected_size) = source_stat.size {
            let copied_size = sftp
                .stat(&temp_path)
                .map_err(|error| RemoteFsError::Other {
                    message: format!("failed to verify remote copy: {error}"),
                })?
                .size
                .ok_or_else(|| RemoteFsError::Other {
                    message: "remote server did not report copied file size".to_string(),
                })?;
            if copied_size != expected_size {
                return Err(RemoteFsError::Other {
                    message: format!(
                        "remote copy size mismatch: expected {expected_size} bytes, got {copied_size}"
                    ),
                });
            }
        }

        let target_perm = source_stat.perm.map(|mode| mode & 0o777).unwrap_or(0o644);
        if let Err(error) = sftp.setstat(
            &temp_path,
            FileStat {
                size: None,
                uid: None,
                gid: None,
                perm: Some(target_perm),
                atime: source_stat.atime,
                mtime: source_stat.mtime,
            },
        ) {
            warn!(
                "failed to preserve remote copy metadata path={}: {error}",
                temp_path.display()
            );
        }

        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(RemoteFsError::Other {
                message: "remote copy cancelled".to_string(),
            });
        }

        sftp.rename(
            &temp_path,
            destination_path,
            Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
        )
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to finalize remote copy: {error}"),
        })
    })();

    match copy_result {
        Ok(()) => {
            temp_lease.mark_resolved();
            Ok(())
        }
        Err(error) => {
            if created_temp {
                unlink_remote_temp_file(sftp, &temp_path, temp_lease);
            } else if !is_connection_error(&error) {
                temp_lease.mark_resolved();
            }
            Err(error)
        }
    }
}

fn remote_entry_names(
    sftp: &Sftp,
    destination_directory: &Path,
) -> Result<HashSet<String>, RemoteFsError> {
    let entries = safe_readdir_entries(sftp, destination_directory)?;
    let mut existing_names = HashSet::new();

    for (entry_path, _) in entries {
        if let Some(name) = entry_path
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .filter(|value| value != "." && value != "..")
        {
            existing_names.insert(name);
        }
    }

    Ok(existing_names)
}

fn resolve_upload_target_name(
    existing_names: &HashSet<String>,
    base_name: &str,
    policy: UploadConflictPolicy,
) -> Result<Option<String>, RemoteFsError> {
    if !existing_names.contains(base_name) {
        return Ok(Some(base_name.to_string()));
    }

    match policy {
        UploadConflictPolicy::Overwrite | UploadConflictPolicy::Replace => {
            Ok(Some(base_name.to_string()))
        }
        UploadConflictPolicy::Skip => Ok(None),
        UploadConflictPolicy::Fail => Err(RemoteFsError::Other {
            message: format!("remote path already exists: {base_name}"),
        }),
    }
}

fn unique_remote_destination(
    sftp: &Sftp,
    destination_directory: &Path,
    base_name: &str,
) -> Result<PathBuf, RemoteFsError> {
    let candidate = remote_join(destination_directory, base_name);
    if !remote_path_exists(sftp, &candidate) {
        return Ok(candidate);
    }

    let (stem, extension) = split_name(base_name);
    let candidate_name_for = |index: usize| -> String {
        let suffix = if index == 1 {
            " copy".to_string()
        } else {
            format!(" copy {index}")
        };
        match extension.as_deref() {
            Some(extension) => format!("{stem}{suffix}.{extension}"),
            None => format!("{stem}{suffix}"),
        }
    };

    // Fast path for the common case: check `copy` and `copy 2` directly before
    // paying for a full directory listing.
    for index in 1..=2 {
        let candidate_name = candidate_name_for(index);
        let candidate = remote_join(destination_directory, &candidate_name);
        if !remote_path_exists(sftp, &candidate) {
            return Ok(candidate);
        }
    }

    // Beyond two collisions, fetch the directory names once instead of issuing
    // up to 1,000 sequential lstat round-trips.
    if let Ok(existing_names) = remote_entry_names(sftp, destination_directory) {
        for index in 3..1000 {
            let candidate_name = candidate_name_for(index);
            if !existing_names.contains(&candidate_name) {
                return Ok(remote_join(destination_directory, &candidate_name));
            }
        }
        return Err(RemoteFsError::Other {
            message: format!("failed to find an available destination name for {base_name}"),
        });
    }

    for index in 3..1000 {
        let candidate_name = candidate_name_for(index);
        let candidate = remote_join(destination_directory, &candidate_name);
        if !remote_path_exists(sftp, &candidate) {
            return Ok(candidate);
        }
    }

    Err(RemoteFsError::Other {
        message: format!("failed to find an available destination name for {base_name}"),
    })
}

fn split_name(name: &str) -> (String, Option<String>) {
    match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => {
            (stem.to_string(), Some(extension.to_string()))
        }
        _ => (name.to_string(), None),
    }
}

fn ensure_local_upload_recursion_depth(depth: u32) -> Result<(), RemoteFsError> {
    if depth > MAX_LOCAL_UPLOAD_RECURSION_DEPTH {
        return Err(RemoteFsError::Other {
            message: format!(
                "local directory nesting exceeds the supported depth of {MAX_LOCAL_UPLOAD_RECURSION_DEPTH} levels"
            ),
        });
    }
    Ok(())
}

fn scan_local_upload_path(
    local_path: &Path,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<UploadScanStats, RemoteFsError> {
    scan_local_upload_path_inner(local_path, cancel_flag, true, 0)
}

fn scan_local_upload_path_inner(
    local_path: &Path,
    cancel_flag: &Arc<AtomicBool>,
    is_root: bool,
    depth: u32,
) -> Result<UploadScanStats, RemoteFsError> {
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return Err(RemoteFsError::Other {
            message: "upload cancelled".to_string(),
        });
    }
    ensure_local_upload_recursion_depth(depth)?;

    let metadata = fs::symlink_metadata(local_path).map_err(|error| RemoteFsError::Other {
        message: format!("failed to read local path metadata: {error}"),
    })?;

    if metadata.file_type().is_symlink() {
        if is_root {
            return Err(RemoteFsError::Other {
                message: format!("symlink upload is not supported: {}", local_path.display()),
            });
        }
        warn!(
            "Skipping nested symlink during local directory upload scan: {}",
            local_path.display()
        );
        return Ok(UploadScanStats::default());
    }

    if metadata.is_dir() {
        let mut stats = UploadScanStats {
            total_bytes: 0,
            total_steps: 1,
            total_files: 0,
        };
        let entries = fs::read_dir(local_path).map_err(|error| RemoteFsError::Other {
            message: format!("failed to read local directory: {error}"),
        })?;
        for entry in entries {
            if cancel_flag.load(AtomicOrdering::SeqCst) {
                return Err(RemoteFsError::Other {
                    message: "upload cancelled".to_string(),
                });
            }
            let entry = entry.map_err(|error| RemoteFsError::Other {
                message: format!("failed to read local directory entry: {error}"),
            })?;
            stats.combine(scan_local_upload_path_inner(
                &entry.path(),
                cancel_flag,
                false,
                depth + 1,
            )?);
        }
        return Ok(stats);
    }

    if metadata.is_file() {
        return Ok(UploadScanStats {
            total_bytes: metadata.len(),
            total_steps: 1,
            total_files: 1,
        });
    }

    Err(RemoteFsError::Other {
        message: format!(
            "unsupported local path type for upload: {}",
            local_path.display()
        ),
    })
}

fn is_private_key_file(path: &std::path::Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let lower = name.to_lowercase();
    lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower.ends_with(".ppk")
        || name == "id_rsa"
        || name == "id_ed25519"
        || name == "id_ecdsa"
        || name == "id_dsa"
}

#[allow(clippy::too_many_arguments)]
fn upload_local_entry_to_path<E: TransferEventEmitter>(
    sftp: &Sftp,
    local_path: &Path,
    remote_path: &Path,
    conflict_policy: UploadConflictPolicy,
    known_remote_directories: &mut RemoteDirectoryCache,
    progress: &mut UploadProgressTracker<E>,
    transfer_buffer: &mut [u8],
    fresh_staging: bool,
    orphans: &SftpOrphanContext,
    warnings: &mut Vec<String>,
) -> Result<(), RemoteFsError> {
    upload_local_entry_to_path_inner(
        sftp,
        local_path,
        remote_path,
        conflict_policy,
        known_remote_directories,
        progress,
        transfer_buffer,
        fresh_staging,
        true,
        0,
        orphans,
        warnings,
    )
}

#[allow(clippy::too_many_arguments)]
fn upload_local_entry_to_path_inner<E: TransferEventEmitter>(
    sftp: &Sftp,
    local_path: &Path,
    remote_path: &Path,
    conflict_policy: UploadConflictPolicy,
    known_remote_directories: &mut RemoteDirectoryCache,
    progress: &mut UploadProgressTracker<E>,
    transfer_buffer: &mut [u8],
    fresh_staging: bool,
    is_root: bool,
    depth: u32,
    orphans: &SftpOrphanContext,
    warnings: &mut Vec<String>,
) -> Result<(), RemoteFsError> {
    progress
        .ensure_not_cancelled()
        .map_err(|message| RemoteFsError::Other { message })?;
    ensure_local_upload_recursion_depth(depth)?;
    let metadata = fs::symlink_metadata(local_path).map_err(|error| RemoteFsError::Other {
        message: format!("failed to read local path metadata: {error}"),
    })?;

    if metadata.file_type().is_symlink() {
        if is_root {
            return Err(RemoteFsError::Other {
                message: format!("symlink upload is not supported: {}", local_path.display()),
            });
        }
        warn!(
            "Skipping nested symlink during local directory upload: {}",
            local_path.display()
        );
        return Ok(());
    }

    if metadata.is_dir() {
        progress
            .set_current_path(Some(path_to_string(local_path)))
            .map_err(|message| RemoteFsError::Other { message })?;
        if fresh_staging {
            // Inside a private 0o700 freshly created staging directory there
            // are no pre-existing entries: create directly to save an lstat RTT.
            match sftp.mkdir(remote_path, 0o755) {
                Ok(()) => {
                    known_remote_directories
                        .known
                        .insert(remote_path.to_path_buf());
                }
                Err(_) => {
                    known_remote_directories.ensure_no_symlink(sftp, remote_path)?;
                }
            }
        } else {
            known_remote_directories.ensure_no_symlink(sftp, remote_path)?;
        }
        progress
            .finish_step()
            .map_err(|message| RemoteFsError::Other { message })?;
        let entries = fs::read_dir(local_path).map_err(|error| RemoteFsError::Other {
            message: format!("failed to read local directory: {error}"),
        })?;
        for entry in entries {
            let entry = entry.map_err(|error| RemoteFsError::Other {
                message: format!("failed to read local directory entry: {error}"),
            })?;
            upload_local_entry_to_path_inner(
                sftp,
                &entry.path(),
                &remote_join(remote_path, &entry.file_name().to_string_lossy()),
                conflict_policy,
                known_remote_directories,
                progress,
                transfer_buffer,
                fresh_staging,
                false,
                depth + 1,
                orphans,
                warnings,
            )?;
        }
        return Ok(());
    }

    if metadata.is_file() {
        progress
            .set_current_path(Some(path_to_string(local_path)))
            .map_err(|message| RemoteFsError::Other { message })?;
        if let Some(parent) = remote_path.parent() {
            known_remote_directories.ensure(sftp, parent)?;
        }
        let upload_mode = if is_private_key_file(remote_path) {
            0o600
        } else {
            0o644
        };
        if fresh_staging {
            // The enclosing `.shellspan-tree-*` staging root is already 0o700
            // and is atomically promoted or recursively removed as a unit, so
            // individual files do not need per-file temp/lstat/setstat/rename.
            upload_regular_file_to_temp(
                sftp,
                local_path,
                remote_path,
                upload_mode,
                progress,
                transfer_buffer,
            )?;
        } else if let Some(warning) = upload_regular_file(
            sftp,
            local_path,
            remote_path,
            upload_mode,
            conflict_policy,
            progress,
            transfer_buffer,
            orphans,
        )? {
            warnings.push(warning);
        }
        progress
            .finish_step()
            .map_err(|message| RemoteFsError::Other { message })?;
        return Ok(());
    }

    Err(RemoteFsError::Other {
        message: format!(
            "unsupported local path type for upload: {}",
            local_path.display()
        ),
    })
}

#[allow(clippy::too_many_arguments)]
fn upload_regular_file<E: TransferEventEmitter>(
    sftp: &Sftp,
    local_path: &Path,
    remote_path: &Path,
    upload_mode: i32,
    conflict_policy: UploadConflictPolicy,
    progress: &mut UploadProgressTracker<E>,
    transfer_buffer: &mut [u8],
    orphans: &SftpOrphanContext,
) -> Result<Option<String>, RemoteFsError> {
    // Stage uploads through a private 0o600 hidden temp file next to the
    // destination instead of creating/removing a per-file staging directory,
    // saving two synchronous SFTP round-trips per file while preserving both
    // privacy during transfer and atomic rename semantics.
    let temp_path = upload_temp_path(remote_path);
    let temp_lease = orphans.track(&temp_path, SftpRemoteOrphanKind::File);
    let result = upload_regular_file_to_temp(
        sftp,
        local_path,
        &temp_path,
        0o600,
        progress,
        transfer_buffer,
    );
    let result = result.and_then(|()| {
        progress
            .ensure_not_cancelled()
            .map_err(|message| RemoteFsError::Other { message })?;
        finalize_uploaded_temp_file(
            sftp,
            &temp_path,
            remote_path,
            upload_mode,
            conflict_policy,
            orphans,
        )
    });
    match result {
        Ok(warning) => {
            temp_lease.mark_resolved();
            Ok(warning)
        }
        Err(error) => {
            unlink_remote_temp_file(sftp, &temp_path, temp_lease);
            Err(error)
        }
    }
}

enum UploadDestinationPlan {
    CreateNew,
    OverwriteNonDirectory,
    ReplaceDirectory,
}

fn inspect_and_prepare_upload_temp_permissions(
    sftp: &Sftp,
    temp_path: &Path,
    remote_path: &Path,
    upload_mode: i32,
    conflict_policy: UploadConflictPolicy,
) -> Result<UploadDestinationPlan, RemoteFsError> {
    let allow_overwrite = matches!(
        conflict_policy,
        UploadConflictPolicy::Overwrite | UploadConflictPolicy::Replace
    );
    let replace_any = conflict_policy == UploadConflictPolicy::Replace;
    let stat = match sftp.lstat(remote_path) {
        Ok(stat) => stat,
        Err(error) if is_remote_path_missing(&error) => {
            if upload_mode != 0o600 && !is_private_key_file(remote_path) {
                sftp.setstat(
                    temp_path,
                    FileStat {
                        size: None,
                        uid: None,
                        gid: None,
                        perm: Some(upload_mode as u32 & 0o777),
                        atime: None,
                        mtime: None,
                    },
                )
                .map_err(|error| RemoteFsError::Other {
                    message: format!(
                        "failed to set permissions for {}: {error}",
                        remote_path.display()
                    ),
                })?;
            }
            return Ok(UploadDestinationPlan::CreateNew);
        }
        Err(error) => {
            return Err(RemoteFsError::Other {
                message: format!(
                    "failed to inspect remote upload destination {}: {error}",
                    remote_path.display()
                ),
            });
        }
    };
    if !allow_overwrite {
        return Err(RemoteFsError::Other {
            message: format!("remote path already exists: {}", remote_path.display()),
        });
    }

    let destination_is_directory = kind_from_permissions(stat.perm) == RemoteFileKind::Directory;
    if destination_is_directory && !replace_any {
        return Err(RemoteFsError::Other {
            message: format!("remote path is a directory: {}", remote_path.display()),
        });
    }

    if let Some(mode) = stat
        .perm
        .filter(|_| kind_from_permissions(stat.perm) == RemoteFileKind::File)
    {
        // Preserve ordinary permissions on the replacement without copying set-id bits.
        // Private key files must always keep strict 0o600 permissions rather than
        // inheriting looser bits from an older remote file.
        let preserved_mode = if is_private_key_file(remote_path) {
            0o600
        } else {
            mode & 0o777
        };
        sftp.setstat(
            temp_path,
            FileStat {
                size: None,
                uid: None,
                gid: None,
                perm: Some(preserved_mode),
                atime: None,
                mtime: None,
            },
        )
        .map_err(|error| RemoteFsError::Other {
            message: format!(
                "failed to preserve permissions for {}: {error}",
                remote_path.display()
            ),
        })?;
    } else if upload_mode != 0o600 && !is_private_key_file(remote_path) {
        sftp.setstat(
            temp_path,
            FileStat {
                size: None,
                uid: None,
                gid: None,
                perm: Some(upload_mode as u32 & 0o777),
                atime: None,
                mtime: None,
            },
        )
        .map_err(|error| RemoteFsError::Other {
            message: format!(
                "failed to set permissions for {}: {error}",
                remote_path.display()
            ),
        })?;
    }

    if destination_is_directory {
        Ok(UploadDestinationPlan::ReplaceDirectory)
    } else {
        Ok(UploadDestinationPlan::OverwriteNonDirectory)
    }
}

fn finalize_uploaded_temp_file(
    sftp: &Sftp,
    temp_path: &Path,
    remote_path: &Path,
    upload_mode: i32,
    conflict_policy: UploadConflictPolicy,
    orphans: &SftpOrphanContext,
) -> Result<Option<String>, RemoteFsError> {
    let plan = inspect_and_prepare_upload_temp_permissions(
        sftp,
        temp_path,
        remote_path,
        upload_mode,
        conflict_policy,
    )?;

    match plan {
        UploadDestinationPlan::CreateNew => {
            sftp.rename(
                temp_path,
                remote_path,
                Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
            )
            .map_err(|error| RemoteFsError::Other {
                message: format!(
                    "failed to finalize remote upload {}: {error}",
                    remote_path.display()
                ),
            })?;
            Ok(None)
        }
        UploadDestinationPlan::OverwriteNonDirectory => {
            // Prefer single-step atomic overwrite (posix-rename@openssh.com)
            // to avoid creating and deleting a `.shellspan-upload-backup-*`
            // entry on servers that support atomic overwrite.
            match sftp.rename(
                temp_path,
                remote_path,
                Some(RenameFlags::ATOMIC | RenameFlags::NATIVE | RenameFlags::OVERWRITE),
            ) {
                Ok(()) => Ok(None),
                Err(first_error) => finalize_uploaded_temp_file_with_backup(
                    sftp,
                    temp_path,
                    remote_path,
                    conflict_policy == UploadConflictPolicy::Replace,
                    Some(&first_error),
                    orphans,
                ),
            }
        }
        UploadDestinationPlan::ReplaceDirectory => finalize_uploaded_temp_file_with_backup(
            sftp,
            temp_path,
            remote_path,
            true,
            None,
            orphans,
        ),
    }
}

fn finalize_uploaded_temp_file_with_backup(
    sftp: &Sftp,
    temp_path: &Path,
    remote_path: &Path,
    replace_any: bool,
    first_error: Option<&ssh2::Error>,
    orphans: &SftpOrphanContext,
) -> Result<Option<String>, RemoteFsError> {
    if let Some(first_error) = first_error {
        let mapped_first = RemoteFsError::Other {
            message: format!(
                "failed to finalize remote upload {}: {first_error}",
                remote_path.display()
            ),
        };
        if is_connection_error(&mapped_first) {
            return Err(mapped_first);
        }
        let destination_stat = sftp.lstat(remote_path).map_err(|error| RemoteFsError::Other {
            message: format!(
                "failed to inspect remote upload destination {} after rename error {first_error}: {error}",
                remote_path.display()
            ),
        })?;
        if kind_from_permissions(destination_stat.perm) == RemoteFileKind::Directory && !replace_any
        {
            return Err(RemoteFsError::Other {
                message: format!(
                    "refusing to replace remote directory {} with a file after rename error: {first_error}",
                    remote_path.display()
                ),
            });
        }
    }

    let backup_path = upload_backup_path(remote_path);
    // Keep the backup hidden from active directory listings, but do NOT
    // persist it into the orphan cleanup journal until the replacement rename
    // succeeds: until then, `backup_path` is the sole copy of the user's data.
    let mut backup_lease = orphans.track_active_only(&backup_path);
    if let Err(error) = sftp.rename(
        remote_path,
        &backup_path,
        Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
    ) {
        let mapped = match first_error {
            Some(first_error) => RemoteFsError::Other {
                message: format!(
                    "failed to prepare overwrite backup for {} after rename error {first_error}: {error}",
                    remote_path.display()
                ),
            },
            None => RemoteFsError::Other {
                message: format!(
                    "failed to prepare overwrite backup for {}: {error}",
                    remote_path.display()
                ),
            },
        };
        backup_lease.mark_resolved();
        return Err(mapped);
    }

    match sftp.rename(
        temp_path,
        remote_path,
        Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
    ) {
        Ok(()) => match remove_remote_orphan_entry(sftp, &backup_path) {
            Ok(_) => {
                backup_lease.mark_resolved();
                Ok(None)
            }
            Err(error) => {
                backup_lease.persist_as_orphan(SftpRemoteOrphanKind::Backup);
                warn!(
                    "Uploaded {} but failed to remove backup {}: {error:?}",
                    remote_path.display(),
                    backup_path.display()
                );
                Ok(Some(backup_cleanup_warning_message(&backup_path)))
            }
        },
        Err(error) => {
            let (rollback_message, restored) =
                rollback_upload_backup(sftp, Some(&backup_path), remote_path);
            if restored {
                backup_lease.mark_resolved();
            }
            Err(RemoteFsError::Other {
                message: match first_error {
                    Some(first_error) => format!(
                        "failed to finalize remote upload {}: {error} (after rename error: {first_error}){rollback_message}",
                        remote_path.display()
                    ),
                    None => format!(
                        "failed to finalize remote upload {}: {error}{rollback_message}",
                        remote_path.display()
                    ),
                },
            })
        }
    }
}

fn is_remote_path_missing(error: &ssh2::Error) -> bool {
    error.code() == ErrorCode::SFTP(LIBSSH2_FX_NO_SUCH_FILE)
}

fn rollback_upload_backup(
    sftp: &Sftp,
    backup_path: Option<&Path>,
    remote_path: &Path,
) -> (String, bool) {
    let Some(backup_path) = backup_path else {
        return (String::new(), true);
    };
    match sftp.rename(
        backup_path,
        remote_path,
        Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
    ) {
        Ok(()) => (" (previous remote entry restored)".to_string(), true),
        Err(error) => (
            format!(
                " (failed to restore previous remote entry from {}: {error})",
                backup_path.display()
            ),
            false,
        ),
    }
}

fn open_local_regular_file_nofollow(local_path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(local_path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "local upload target is not a regular file",
        ));
    }
    Ok(file)
}

fn upload_regular_file_to_temp<E: TransferEventEmitter>(
    sftp: &Sftp,
    local_path: &Path,
    temp_path: &Path,
    upload_mode: i32,
    progress: &mut UploadProgressTracker<E>,
    transfer_buffer: &mut [u8],
) -> Result<(), RemoteFsError> {
    let mut local_file =
        open_local_regular_file_nofollow(local_path).map_err(|error| RemoteFsError::Other {
            message: format!("failed to open local file: {error}"),
        })?;
    let mut remote_file = sftp
        .open_mode(
            temp_path,
            OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::TRUNCATE | OpenFlags::EXCLUSIVE,
            upload_mode,
            OpenType::File,
        )
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to create remote upload temp file: {error}"),
        })?;
    let mut bytes_written = 0_u64;
    loop {
        progress
            .ensure_not_cancelled()
            .map_err(|message| RemoteFsError::Other { message })?;
        let read = match transfer_chunk(&mut local_file, &mut remote_file, transfer_buffer) {
            Ok(read) => read,
            Err(TransferChunkError::Read(error)) => {
                return Err(RemoteFsError::Other {
                    message: format!("failed to read local file for upload: {error}"),
                });
            }
            Err(TransferChunkError::Write(error)) => {
                return Err(RemoteFsError::Other {
                    message: format!("failed to upload local file: {error}"),
                });
            }
        };
        if read == 0 {
            break;
        }
        bytes_written = bytes_written.saturating_add(read as u64);
        progress
            .advance_bytes(read as u64)
            .map_err(|message| RemoteFsError::Other { message })?;
    }
    remote_file.flush().map_err(|error| RemoteFsError::Other {
        message: format!("failed to flush remote upload: {error}"),
    })?;
    drop(remote_file);

    let uploaded_size = sftp
        .stat(temp_path)
        .map_err(|error| RemoteFsError::Other {
            message: format!("failed to verify remote upload: {error}"),
        })?
        .size
        .ok_or_else(|| RemoteFsError::Other {
            message: "remote server did not report uploaded file size".to_string(),
        })?;
    if uploaded_size != bytes_written {
        return Err(RemoteFsError::Other {
            message: format!(
                "remote upload size mismatch: expected {bytes_written} bytes, got {uploaded_size}"
            ),
        });
    }

    Ok(())
}

fn map_remote_file(path: PathBuf, stat: FileStat) -> RemoteFileEntry {
    let path_string = path_to_string(&path);
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| path_string.clone());

    RemoteFileEntry {
        path: path_string,
        name,
        kind: kind_from_permissions(stat.perm),
        size: stat.size,
        modified_at: stat.mtime,
        permissions: stat.perm,
        owner_uid: stat.uid,
        group_gid: stat.gid,
        owner_name: None,
        group_name: None,
    }
}

fn sort_remote_entries(left: &RemoteFileEntry, right: &RemoteFileEntry) -> Ordering {
    match (left.kind, right.kind) {
        (RemoteFileKind::Directory, RemoteFileKind::Directory)
        | (RemoteFileKind::File, RemoteFileKind::File)
        | (RemoteFileKind::Symlink, RemoteFileKind::Symlink)
        | (RemoteFileKind::Other, RemoteFileKind::Other) => {
            cmp_ascii_case_insensitive(&left.name, &right.name)
        }
        (RemoteFileKind::Directory, _) => Ordering::Less,
        (_, RemoteFileKind::Directory) => Ordering::Greater,
        _ => cmp_ascii_case_insensitive(&left.name, &right.name),
    }
}

fn cmp_ascii_case_insensitive(a: &str, b: &str) -> Ordering {
    let mut a_iter = a.as_bytes().iter().map(|c| c.to_ascii_lowercase());
    let mut b_iter = b.as_bytes().iter().map(|c| c.to_ascii_lowercase());
    loop {
        match (a_iter.next(), b_iter.next()) {
            (Some(l), Some(r)) => match l.cmp(&r) {
                Ordering::Equal => continue,
                other => return other,
            },
            (Some(_), None) => return Ordering::Greater,
            (None, Some(_)) => return Ordering::Less,
            (None, None) => return Ordering::Equal,
        }
    }
}

fn kind_from_permissions(permissions: Option<u32>) -> RemoteFileKind {
    const FILE_TYPE_MASK: u32 = 0o170000;
    const DIRECTORY_MASK: u32 = 0o040000;
    const FILE_MASK: u32 = 0o100000;
    const SYMLINK_MASK: u32 = 0o120000;

    match permissions.map(|value| value & FILE_TYPE_MASK) {
        Some(DIRECTORY_MASK) => RemoteFileKind::Directory,
        Some(FILE_MASK) => RemoteFileKind::File,
        Some(SYMLINK_MASK) => RemoteFileKind::Symlink,
        _ => RemoteFileKind::Other,
    }
}

fn path_to_string(path: &Path) -> String {
    portable_local_path(path)
}

// Remote paths are POSIX regardless of the host platform: `Path::join` would
// use `\` on Windows and corrupt paths sent to the SFTP server, so remote path
// segments are always joined through posix_join instead.
fn remote_join(parent: &Path, child: &str) -> PathBuf {
    PathBuf::from(posix_join(&path_to_string(parent), child))
}

fn open_path_with_default_app(path: &Path) -> Result<(), RemoteFsError> {
    // The path is passed as a plain argument (no shell involved), so file names
    // containing characters like `(`, `)`, `%`, `&` are safe to open.
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut cmd = Command::new("/usr/bin/open");
        cmd.arg("--").arg(path);
        cmd
    };

    #[cfg(target_os = "windows")]
    let mut command = {
        let explorer = std::env::var_os("SystemRoot")
            .map(|root| PathBuf::from(root).join("explorer.exe"))
            .filter(|candidate| candidate.is_file())
            .unwrap_or_else(|| PathBuf::from("explorer.exe"));
        let mut cmd = Command::new(explorer);
        cmd.arg(path);
        cmd
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let opener = ["/usr/bin/xdg-open", "/bin/xdg-open"]
            .into_iter()
            .find(|candidate| Path::new(candidate).is_file())
            .unwrap_or("xdg-open");
        let mut cmd = Command::new(opener);
        cmd.arg(path);
        cmd
    };

    let mut child = command.spawn().map_err(|error| RemoteFsError::Other {
        message: format!("failed to open file with default app: {error}"),
    })?;
    // Reap the launcher process on a background thread so Unix does not
    // accumulate zombie children when files are opened repeatedly.
    let _ = thread::Builder::new()
        .name("sftp-open-reap".to_string())
        .spawn(move || {
            let _ = child.wait();
        });
    Ok(())
}

// --- System OpenSSH SFTP transport dispatchers ---

fn with_system_openssh_pooled_sftp<T>(
    connection: &RemoteConnectionRequest,
    cancel: Option<&AtomicBool>,
    op: impl FnOnce(&crate::system_ssh::sftp::SystemOpenSshSftpClient) -> Result<T, RemoteFsError>,
) -> Result<T, RemoteFsError> {
    let client = crate::system_ssh::sftp::acquire_pooled_system_sftp(
        connection,
        crate::system_ssh::ControlMasterManager::global(),
        cancel,
    )?;
    let guard = client
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let result = op(&guard);
    if let Err(ref error) = result {
        if is_connection_error(error) {
            crate::system_ssh::sftp::invalidate_pooled_system_sftp(connection);
        }
    }
    result
}

fn system_openssh_list_directory(
    request: RemoteDirectoryRequest,
    cache: Option<&RemoteIdentityCache>,
    orphans: Option<&SftpOrphanRegistry>,
    superseded: &AtomicBool,
) -> Result<RemoteDirectoryListing, RemoteFsError> {
    ensure_directory_request_current(superseded)?;
    let scope = remote_identity_scope(&request.connection);
    let requested_path = request.path.as_deref().unwrap_or(".");
    let (mut listing, active_before) =
        with_system_openssh_pooled_sftp(&request.connection, Some(superseded), |client| {
            let active_before = snapshot_active_internal_paths(&request.connection, orphans);
            let resolved_path = client.realpath(Path::new(requested_path), Some(superseded))?;
            ensure_directory_request_current(superseded)?;
            let mut entries = client
                .readdir(&resolved_path, Some(superseded))?
                .into_iter()
                .map(|(path, stat)| map_remote_file(path, stat))
                .collect::<Vec<_>>();
            ensure_directory_request_current(superseded)?;
            entries.sort_by(sort_remote_entries);
            let current_path = path_to_string(&resolved_path);
            let parent_path = resolved_path.parent().and_then(|parent| {
                let next_parent = path_to_string(parent);
                if next_parent == current_path {
                    None
                } else {
                    Some(next_parent)
                }
            });
            Ok((
                RemoteDirectoryListing {
                    path: current_path,
                    parent_path,
                    entries,
                },
                active_before,
            ))
        })?;
    ensure_directory_request_current(superseded)?;
    let active_after = snapshot_active_internal_paths(&request.connection, orphans);
    filter_active_internal_entries(&active_before, &active_after, &mut listing.entries);
    apply_cached_entry_owner_names(&scope, cache, &mut listing.entries);
    Ok(listing)
}

fn system_openssh_resolve_missing_identity_names(
    scope: &str,
    connection: &RemoteConnectionRequest,
    cache: Option<&RemoteIdentityCache>,
    missing_owner_ids: &[u32],
    missing_group_ids: &[u32],
    owner_names: &mut HashMap<u32, String>,
    group_names: &mut HashMap<u32, String>,
    superseded: &AtomicBool,
) -> Result<(), RemoteFsError> {
    if missing_owner_ids.is_empty() && missing_group_ids.is_empty() {
        return Ok(());
    }
    let command = r#"awk -F: 'NR==FNR{print "U:"$3":"$1;next}{print "G:"$3":"$1}' /etc/passwd /etc/group 2>/dev/null || true"#;
    let Ok(output) = crate::system_ssh::exec::exec_system_openssh_command(
        connection,
        crate::system_ssh::ControlMasterManager::global(),
        command,
        Duration::from_secs(6),
        256 * 1024,
        16 * 1024,
        Some(superseded),
    ) else {
        return Ok(());
    };
    let mut parsed_users = HashMap::new();
    let mut parsed_groups = HashMap::new();
    for line in output.stdout.lines() {
        let mut parts = line.splitn(3, ':');
        let (Some(kind), Some(id_str), Some(name)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let Ok(id) = id_str.parse::<u32>() else {
            continue;
        };
        if name.trim().is_empty() {
            continue;
        }
        match kind {
            "U" => {
                parsed_users.insert(id, name.to_string());
            }
            "G" => {
                parsed_groups.insert(id, name.to_string());
            }
            _ => {}
        }
    }
    for &uid in missing_owner_ids {
        if let Some(name) = parsed_users.get(&uid) {
            owner_names.insert(uid, name.clone());
            if let Some(cache) = cache {
                cache.insert(scope, uid, RemoteIdentityKind::User, name.clone());
            }
        }
    }
    for &gid in missing_group_ids {
        if let Some(name) = parsed_groups.get(&gid) {
            group_names.insert(gid, name.clone());
            if let Some(cache) = cache {
                cache.insert(scope, gid, RemoteIdentityKind::Group, name.clone());
            }
        }
    }
    Ok(())
}

fn system_openssh_create_entry(request: CreateRemoteEntryRequest) -> Result<(), RemoteFsError> {
    validate_remote_name(&request.name)?;
    with_system_openssh_pooled_sftp(&request.connection, None, |client| {
        let parent_path = Path::new(&request.parent_path);
        let parent_stat = client.stat(parent_path, None)?;
        if kind_from_permissions(parent_stat.perm) != RemoteFileKind::Directory {
            return Err(RemoteFsError::Other {
                message: format!("remote parent is not a directory: {}", request.parent_path),
            });
        }
        let target_path = remote_join(parent_path, request.name.trim());
        if client.lstat(&target_path, None).is_ok() {
            return Err(RemoteFsError::Other {
                message: format!(
                    "remote path already exists: {}",
                    path_to_string(&target_path)
                ),
            });
        }
        match request.kind {
            CreateRemoteEntryKind::Directory => client.mkdir(&target_path, 0o755),
            CreateRemoteEntryKind::File => client.create_empty_file(&target_path),
        }
    })
}

fn system_openssh_rename_path(request: RenameRemotePathRequest) -> Result<(), RemoteFsError> {
    validate_remote_name(&request.new_name)?;
    let validated_source = validate_remote_path(&request.path, false)?;
    with_system_openssh_pooled_sftp(&request.connection, None, |client| {
        let source_path = Path::new(&validated_source);
        let parent_path = source_path.parent().ok_or_else(|| RemoteFsError::Other {
            message: "unable to resolve parent path for rename".to_string(),
        })?;
        let target_path = remote_join(parent_path, request.new_name.trim());
        if source_path == target_path {
            return Ok(());
        }
        if client.lstat(&target_path, None).is_ok() {
            return Err(RemoteFsError::Other {
                message: format!(
                    "remote path already exists: {}",
                    path_to_string(&target_path)
                ),
            });
        }
        client.rename(source_path, &target_path)
    })
}

fn system_openssh_update_permissions(
    request: UpdateRemotePermissionsRequest,
) -> Result<(), RemoteFsError> {
    if request.permissions > 0o7777 {
        return Err(RemoteFsError::Other {
            message: format!(
                "invalid remote permissions mode: {:o} (must be within 0000..=7777)",
                request.permissions
            ),
        });
    }
    with_system_openssh_pooled_sftp(&request.connection, None, |client| {
        client.setstat_permissions(Path::new(&request.path), request.permissions)
    })
}

fn system_openssh_delete_paths(
    request: DeleteRemotePathRequest,
    cancel_flag: Arc<AtomicBool>,
) -> Result<(), RemoteFsError> {
    let validated_paths = request
        .paths
        .iter()
        .map(|path| validate_remote_path(path, false))
        .collect::<Result<Vec<_>, _>>()?;
    let client = crate::system_ssh::sftp::SystemOpenSshSftpClient::connect(
        &request.connection,
        crate::system_ssh::ControlMasterManager::global(),
        Some(&cancel_flag),
    )?;
    for path in validated_paths {
        client.delete_recursive(Path::new(&path), Some(&cancel_flag))?;
    }
    Ok(())
}

fn system_openssh_download_open_copy(
    request: &OpenRemoteFileRequest,
    open_root: &Path,
    cancel_flag: &AtomicBool,
) -> Result<(PathBuf, OpenTempDirectory), RemoteFsError> {
    let client = crate::system_ssh::sftp::SystemOpenSshSftpClient::connect(
        &request.connection,
        crate::system_ssh::ControlMasterManager::global(),
        Some(cancel_flag),
    )?;
    let remote_path = Path::new(&request.path);
    let stat = client.lstat(remote_path, Some(cancel_flag))?;
    let target_stat = if kind_from_permissions(stat.perm) == RemoteFileKind::Symlink {
        client.stat(remote_path, Some(cancel_flag))?
    } else {
        stat
    };
    match kind_from_permissions(target_stat.perm) {
        RemoteFileKind::File => {}
        RemoteFileKind::Directory => {
            return Err(RemoteFsError::Other {
                message: "cannot open a directory with an external application".to_string(),
            });
        }
        _ => {
            return Err(RemoteFsError::Other {
                message: "cannot open a special remote file".to_string(),
            });
        }
    }
    let target_size = target_stat.size.unwrap_or(0);
    if target_size > OPEN_FILE_SIZE_LIMIT {
        return Err(RemoteFsError::Other {
            message: format!(
                "file too large to open: {} bytes (limit: {} bytes)",
                target_size, OPEN_FILE_SIZE_LIMIT
            ),
        });
    }
    prepare_private_open_root(open_root)?;
    cleanup_stale_open_temp_files(open_root);
    let temp_directory = OpenTempDirectory::create(open_root)?;
    let local_path = temp_directory.path.join(open_temp_file_name(&request.path));
    let mut local_file = create_private_open_temp_file(&local_path)?;
    let mut written = 0_u64;
    client.download_to_writer(
        remote_path,
        &mut local_file,
        Some(cancel_flag),
        &mut |chunk| {
            written = written.saturating_add(chunk);
        },
    )?;
    if written > OPEN_FILE_SIZE_LIMIT {
        return Err(RemoteFsError::Other {
            message: format!(
                "file too large to open: {} bytes (limit: {} bytes)",
                written, OPEN_FILE_SIZE_LIMIT
            ),
        });
    }
    drop(local_file);
    mark_remote_open_quarantine(&local_path);
    Ok((local_path, temp_directory))
}

fn system_openssh_read_file_raw(
    request: ReadRemoteFileRequest,
    cancel_flag: &AtomicBool,
) -> Result<RawFilePreviewResponse, RemoteFsError> {
    let remote_path = Path::new(&request.path);
    let file_name = remote_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| request.path.clone());
    with_system_openssh_pooled_sftp(&request.connection, Some(cancel_flag), |client| {
        let stat = client.stat(remote_path, Some(cancel_flag))?;
        if kind_from_permissions(stat.perm) == RemoteFileKind::Directory {
            return Err(RemoteFsError::Other {
                message: "cannot preview a directory".to_string(),
            });
        }
        let size = stat.size.unwrap_or(0);
        let requires_complete_file = preview_extension_requires_complete_file(&file_name);
        let read_limit = if requires_complete_file {
            PREVIEW_COMPLETE_FILE_SIZE_LIMIT
        } else {
            PREVIEW_TEXT_PREFIX_SIZE_LIMIT
        };
        if requires_complete_file && size > read_limit {
            return Ok(RawFilePreviewResponse {
                path: request.path.clone(),
                name: file_name,
                size,
                is_text: false,
                content_encoding: "none".to_string(),
                truncated: true,
                payload: Vec::new(),
            });
        }
        let (buffer, truncated, _) =
            client.read_file_bounded(remote_path, read_limit as usize, Some(cancel_flag))?;
        if truncated && requires_complete_file {
            return Ok(RawFilePreviewResponse {
                path: request.path.clone(),
                name: file_name,
                size,
                is_text: false,
                content_encoding: "none".to_string(),
                truncated: true,
                payload: Vec::new(),
            });
        }
        let decoded_text = decode_file_preview_text(&file_name, &buffer, truncated);
        let (payload, is_text, content_encoding) = match decoded_text {
            Some(text) => (text.into_bytes(), true, "utf8".to_string()),
            None => (buffer, false, "binary".to_string()),
        };
        Ok(RawFilePreviewResponse {
            path: request.path.clone(),
            name: file_name,
            size,
            is_text,
            content_encoding,
            truncated,
            payload,
        })
    })
}

fn system_openssh_read_file_for_edit(
    request: ReadRemoteFileRequest,
    cancel_flag: &AtomicBool,
) -> Result<ReadEditableFileResponse, RemoteFsError> {
    let remote_path = Path::new(&request.path);
    let file_name = remote_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| request.path.clone());
    with_system_openssh_pooled_sftp(&request.connection, Some(cancel_flag), |client| {
        let stat = client.stat(remote_path, Some(cancel_flag))?;
        if kind_from_permissions(stat.perm) == RemoteFileKind::Directory {
            return Err(RemoteFsError::Other {
                message: "cannot open a directory for editing".to_string(),
            });
        }
        let size = stat.size.unwrap_or(0);
        let modified_ms = stat.mtime.map(|seconds| seconds.saturating_mul(1000));
        let (mut buffer, truncated_at_limit, _) = client.read_file_bounded(
            remote_path,
            EDIT_REMOTE_FILE_SIZE_LIMIT as usize,
            Some(cancel_flag),
        )?;
        if size > EDIT_REMOTE_FILE_SIZE_LIMIT || truncated_at_limit {
            if buffer.len() as u64 > PREVIEW_TEXT_PREFIX_SIZE_LIMIT {
                buffer.truncate(PREVIEW_TEXT_PREFIX_SIZE_LIMIT as usize);
            }
            let decoded_text = decode_file_preview_text(&file_name, &buffer, true);
            let (content, is_text, content_encoding) = match decoded_text {
                Some(text) => (text, true, "utf8".to_string()),
                None => (
                    base64::engine::general_purpose::STANDARD.encode(&buffer),
                    false,
                    "base64".to_string(),
                ),
            };
            return Ok(ReadEditableFileResponse {
                path: request.path.clone(),
                name: file_name,
                content,
                size: size.max(EDIT_REMOTE_FILE_SIZE_LIMIT + 1),
                is_text,
                content_encoding,
                truncated: true,
                editable: false,
                large_file_mode: true,
                read_only_reason: Some(FileEditReadOnlyReason::TooLarge),
                line_ending: TextLineEnding::Lf,
                has_bom: false,
                sha256: None,
                modified_ms,
            });
        }
        match analyze_editable_utf8_bytes(&buffer) {
            Ok(analyzed) => Ok(ReadEditableFileResponse {
                path: request.path.clone(),
                name: file_name,
                content: analyzed.content,
                size: buffer.len() as u64,
                is_text: true,
                content_encoding: "utf8".to_string(),
                truncated: false,
                editable: true,
                large_file_mode: analyzed.large_file_mode,
                read_only_reason: None,
                line_ending: analyzed.line_ending,
                has_bom: analyzed.has_bom,
                sha256: Some(analyzed.sha256),
                modified_ms,
            }),
            Err(reason) => {
                let preview_slice = if buffer.len() as u64 > PREVIEW_TEXT_PREFIX_SIZE_LIMIT {
                    &buffer[..PREVIEW_TEXT_PREFIX_SIZE_LIMIT as usize]
                } else {
                    &buffer[..]
                };
                let truncated = buffer.len() as u64 > PREVIEW_TEXT_PREFIX_SIZE_LIMIT;
                let decoded_text = decode_file_preview_text(&file_name, preview_slice, truncated);
                let (content, is_text, content_encoding) = match decoded_text {
                    Some(text) => (text, true, "utf8".to_string()),
                    None => (
                        base64::engine::general_purpose::STANDARD.encode(preview_slice),
                        false,
                        "base64".to_string(),
                    ),
                };
                Ok(ReadEditableFileResponse {
                    path: request.path.clone(),
                    name: file_name,
                    content,
                    size: buffer.len() as u64,
                    is_text,
                    content_encoding,
                    truncated,
                    editable: false,
                    large_file_mode: false,
                    read_only_reason: Some(reason),
                    line_ending: TextLineEnding::Lf,
                    has_bom: false,
                    sha256: None,
                    modified_ms,
                })
            }
        }
    })
}

fn system_openssh_write_file(
    request: WriteRemoteFileRequest,
    cancel_flag: &AtomicBool,
) -> Result<WriteFileResponse, RemoteFsError> {
    if request.content.len() as u64 > EDIT_REMOTE_FILE_SIZE_LIMIT {
        return Err(RemoteFsError::Other {
            message: format!(
                "remote file content exceeds editable size limit ({} bytes)",
                EDIT_REMOTE_FILE_SIZE_LIMIT
            ),
        });
    }
    let validated_path = validate_remote_path(&request.path, false)?;
    let encoded =
        encode_editable_text_bytes(&request.content, request.line_ending, request.has_bom);
    if encoded.len() as u64 > EDIT_REMOTE_FILE_SIZE_LIMIT {
        return Err(RemoteFsError::Other {
            message: format!(
                "remote file content exceeds editable size limit ({} bytes)",
                EDIT_REMOTE_FILE_SIZE_LIMIT
            ),
        });
    }

    with_system_openssh_pooled_sftp(&request.connection, Some(cancel_flag), |client| {
        let remote_path = Path::new(&validated_path);
        let existing_stat = client.stat(remote_path, Some(cancel_flag)).ok();
        if !request.force {
            if let Some(expected_sha) = request.expected_sha256.as_deref() {
                match existing_stat {
                    None => {
                        return Ok(WriteFileResponse {
                            status: "conflict".to_string(),
                            path: request.path.clone(),
                            size: 0,
                            sha256: String::new(),
                            modified_ms: None,
                        });
                    }
                    Some(ref stat) => {
                        if let (Some(expected_size), Some(actual_size)) =
                            (request.expected_size, stat.size)
                        {
                            if actual_size != expected_size {
                                return Ok(WriteFileResponse {
                                    status: "conflict".to_string(),
                                    path: request.path.clone(),
                                    size: actual_size,
                                    sha256: String::new(),
                                    modified_ms: stat
                                        .mtime
                                        .map(|seconds| seconds.saturating_mul(1000)),
                                });
                            }
                        }
                        let (existing_bytes, _, _) = client.read_file_bounded(
                            remote_path,
                            EDIT_REMOTE_FILE_SIZE_LIMIT as usize,
                            Some(cancel_flag),
                        )?;
                        let current_sha = compute_sha256_hex(&existing_bytes);
                        if current_sha != expected_sha {
                            return Ok(WriteFileResponse {
                                status: "conflict".to_string(),
                                path: request.path.clone(),
                                size: stat.size.unwrap_or(existing_bytes.len() as u64),
                                sha256: current_sha,
                                modified_ms: stat.mtime.map(|seconds| seconds.saturating_mul(1000)),
                            });
                        }
                    }
                }
            }
        }
        let existing_mode = existing_stat
            .and_then(|stat| stat.perm)
            .map(|perm| perm & 0o7777);
        let updated_stat = client.write_file_bytes(remote_path, &encoded, existing_mode)?;
        let new_sha256 = compute_sha256_hex(&encoded);
        Ok(WriteFileResponse {
            status: "saved".to_string(),
            path: request.path.clone(),
            size: encoded.len() as u64,
            sha256: new_sha256,
            modified_ms: updated_stat
                .mtime
                .map(|seconds| seconds.saturating_mul(1000)),
        })
    })
}

fn system_openssh_upload_local_paths<E: TransferEventEmitter>(
    emitter: E,
    request: UploadLocalPathsRequest,
    cancel_flag: Arc<AtomicBool>,
) -> Result<TransferBatchResult, RemoteFsError> {
    if request.local_paths.is_empty() {
        return Err(RemoteFsError::Other {
            message: "no local files were provided for upload".to_string(),
        });
    }
    let client = crate::system_ssh::sftp::SystemOpenSshSftpClient::connect(
        &request.connection,
        crate::system_ssh::ControlMasterManager::global(),
        Some(&cancel_flag),
    )?;
    let destination_directory = Path::new(&request.destination_directory);
    let dest_stat = client.stat(destination_directory, Some(&cancel_flag))?;
    if kind_from_permissions(dest_stat.perm) != RemoteFileKind::Directory {
        return Err(RemoteFsError::Other {
            message: format!(
                "remote destination is not a directory: {}",
                request.destination_directory
            ),
        });
    }
    let mut items = Vec::with_capacity(request.local_paths.len());
    let mut progress = UploadProgressTracker::new(
        emitter,
        request.operation_id.clone(),
        cancel_flag.clone(),
        UploadScanStats {
            total_bytes: 0,
            total_files: request.local_paths.len() as u64,
            total_steps: request.local_paths.len() as u64,
        },
    );
    for (index, local_path_str) in request.local_paths.iter().enumerate() {
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(RemoteFsError::Other {
                message: "upload cancelled".to_string(),
            });
        }
        let _ = progress.set_current_path(Some(local_path_str.clone()));
        let local_path = Path::new(local_path_str);
        let file_name = match local_path.file_name().and_then(|n| n.to_str()) {
            Some(name) if !name.is_empty() => name,
            _ => {
                items.push(TransferItemResult {
                    source_path: local_path_str.clone(),
                    destination_path: None,
                    status: TransferItemStatus::Failed,
                    error: Some("invalid local source path".to_string()),
                    warnings: Vec::new(),
                });
                let _ = progress.finish_step();
                continue;
            }
        };
        let policy = request
            .conflict_policies
            .get(index)
            .copied()
            .unwrap_or(UploadConflictPolicy::Overwrite);
        let target_path = remote_join(destination_directory, file_name);
        if client.lstat(&target_path, Some(&cancel_flag)).is_ok() {
            match policy {
                UploadConflictPolicy::Skip => {
                    items.push(TransferItemResult {
                        source_path: local_path_str.clone(),
                        destination_path: Some(path_to_string(&target_path)),
                        status: TransferItemStatus::Skipped,
                        error: None,
                        warnings: Vec::new(),
                    });
                    let _ = progress.finish_step();
                    continue;
                }
                UploadConflictPolicy::Fail => {
                    items.push(TransferItemResult {
                        source_path: local_path_str.clone(),
                        destination_path: Some(path_to_string(&target_path)),
                        status: TransferItemStatus::Failed,
                        error: Some(format!(
                            "remote path already exists: {}",
                            path_to_string(&target_path)
                        )),
                        warnings: Vec::new(),
                    });
                    let _ = progress.finish_step();
                    continue;
                }
                UploadConflictPolicy::Replace => {
                    client.delete_recursive(&target_path, Some(&cancel_flag))?;
                }
                UploadConflictPolicy::Overwrite => {}
            }
        }
        let upload_res = system_openssh_upload_entry(
            &client,
            local_path,
            &target_path,
            &cancel_flag,
            &mut |chunk| {
                let _ = progress.advance_bytes(chunk);
            },
        );
        let _ = progress.finish_step();
        match upload_res {
            Ok(()) => items.push(TransferItemResult {
                source_path: local_path_str.clone(),
                destination_path: Some(path_to_string(&target_path)),
                status: TransferItemStatus::Completed,
                error: None,
                warnings: Vec::new(),
            }),
            Err(error) => items.push(TransferItemResult {
                source_path: local_path_str.clone(),
                destination_path: Some(path_to_string(&target_path)),
                status: TransferItemStatus::Failed,
                error: Some(remote_fs_error_message(&error)),
                warnings: Vec::new(),
            }),
        }
    }
    let _ = progress.set_current_path(None);
    Ok(TransferBatchResult { items })
}

fn system_openssh_upload_entry(
    client: &crate::system_ssh::sftp::SystemOpenSshSftpClient,
    local_path: &Path,
    remote_path: &Path,
    cancel_flag: &AtomicBool,
    on_chunk: &mut dyn FnMut(u64),
) -> Result<(), RemoteFsError> {
    let meta = fs::metadata(local_path).map_err(|error| RemoteFsError::Other {
        message: format!("failed to inspect local path: {error}"),
    })?;
    if meta.is_dir() {
        if client.stat(remote_path, Some(cancel_flag)).is_err() {
            client.mkdir(remote_path, 0o755)?;
        }
        for entry in fs::read_dir(local_path).map_err(|error| RemoteFsError::Other {
            message: format!("failed to read local directory: {error}"),
        })? {
            let entry = entry.map_err(|error| RemoteFsError::Other {
                message: format!("failed to read local directory entry: {error}"),
            })?;
            let child_name = entry.file_name().to_string_lossy().into_owned();
            let child_remote = remote_join(remote_path, &child_name);
            system_openssh_upload_entry(
                client,
                &entry.path(),
                &child_remote,
                cancel_flag,
                on_chunk,
            )?;
        }
        Ok(())
    } else {
        let mut file = fs::File::open(local_path).map_err(|error| RemoteFsError::Other {
            message: format!("failed to open local file for upload: {error}"),
        })?;
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            Some(meta.permissions().mode() & 0o777)
        };
        #[cfg(not(unix))]
        let mode = Some(0o644);
        client.upload_from_reader(remote_path, &mut file, mode, Some(cancel_flag), on_chunk)?;
        Ok(())
    }
}

fn system_openssh_download_remote_paths<E: TransferEventEmitter>(
    emitter: E,
    request: DownloadRemotePathsRequest,
    cancel_flag: Arc<AtomicBool>,
) -> Result<TransferBatchResult, RemoteFsError> {
    if request.remote_paths.is_empty() {
        return Err(RemoteFsError::Other {
            message: "no remote paths were provided for download".to_string(),
        });
    }
    if !request.conflict_policies.is_empty()
        && request.conflict_policies.len() != request.remote_paths.len()
    {
        return Err(RemoteFsError::Other {
            message: "download conflict policy count does not match remote paths".to_string(),
        });
    }
    if request.save_destination.is_some()
        && (request.remote_paths.len() != 1
            || !request.remote_paths[0].starts_with('/')
            || !request.conflict_policies.is_empty())
    {
        return Err(RemoteFsError::Other {
            message: "save as requires one absolute remote file path".into(),
        });
    }
    let client = crate::system_ssh::sftp::SystemOpenSshSftpClient::connect(
        &request.connection,
        crate::system_ssh::ControlMasterManager::global(),
        Some(&cancel_flag),
    )?;
    let destination_directory = Path::new(&request.destination_directory);
    if request.save_destination.is_none() {
        fs::create_dir_all(destination_directory).map_err(|error| RemoteFsError::Other {
            message: format!("failed to create destination directory: {error}"),
        })?;
    }
    let mut items = Vec::with_capacity(request.remote_paths.len());
    let mut progress = DownloadProgressTracker::new(
        emitter,
        request.operation_id.clone(),
        cancel_flag.clone(),
        DownloadScanStats {
            total_bytes: 0,
            total_files: request.remote_paths.len() as u64,
            total_steps: request.remote_paths.len() as u64,
        },
    );
    if let Some(approved) = request.save_destination.as_ref() {
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(RemoteFsError::Other {
                message: "download cancelled".to_string(),
            });
        }
        let remote_path_str = &request.remote_paths[0];
        let remote_path = Path::new(remote_path_str);
        let _ = progress.set_current_path(Some(remote_path_str.clone()));
        let download_res = (|| -> Result<(), RemoteFsError> {
            let stat = client.stat(remote_path, Some(&cancel_flag))?;
            if kind_from_permissions(stat.perm) != RemoteFileKind::File {
                return Err(RemoteFsError::Other {
                    message: "save as only supports downloading a single regular file".to_string(),
                });
            }
            let mut staging = approved
                .create_staging_file()
                .map_err(|message| RemoteFsError::Other { message })?;
            client.download_to_writer(
                remote_path,
                staging.as_file_mut(),
                Some(&cancel_flag),
                &mut |chunk| {
                    let _ = progress.advance_bytes(chunk);
                },
            )?;
            if cancel_flag.load(AtomicOrdering::SeqCst) {
                return Err(RemoteFsError::Other {
                    message: "download cancelled".to_string(),
                });
            }
            staging
                .persist()
                .map_err(|message| RemoteFsError::Other { message })
        })();
        let _ = progress.finish_step();
        let _ = progress.set_current_path(None);
        let dest_str = path_to_string(Path::new(&approved.path));
        match download_res {
            Ok(()) => items.push(TransferItemResult {
                source_path: remote_path_str.clone(),
                destination_path: Some(dest_str),
                status: TransferItemStatus::Completed,
                error: None,
                warnings: Vec::new(),
            }),
            Err(error) => items.push(TransferItemResult {
                source_path: remote_path_str.clone(),
                destination_path: Some(dest_str),
                status: TransferItemStatus::Failed,
                error: Some(remote_fs_error_message(&error)),
                warnings: Vec::new(),
            }),
        }
        return Ok(TransferBatchResult { items });
    }
    for (index, remote_path_str) in request.remote_paths.iter().enumerate() {
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err(RemoteFsError::Other {
                message: "download cancelled".to_string(),
            });
        }
        let _ = progress.set_current_path(Some(remote_path_str.clone()));
        let remote_path = Path::new(remote_path_str);
        let file_name = match remote_path.file_name().and_then(|n| n.to_str()) {
            Some(name) if crate::system_ssh::sftp::is_safe_sftp_entry_name(name) => name,
            _ => {
                items.push(TransferItemResult {
                    source_path: remote_path_str.clone(),
                    destination_path: None,
                    status: TransferItemStatus::Failed,
                    error: Some("invalid remote source path".to_string()),
                    warnings: Vec::new(),
                });
                let _ = progress.finish_step();
                continue;
            }
        };
        let local_target = destination_directory.join(file_name);
        let policy = request
            .conflict_policies
            .get(index)
            .copied()
            .unwrap_or(UploadConflictPolicy::Overwrite);
        if local_target.exists() {
            match policy {
                UploadConflictPolicy::Skip => {
                    items.push(TransferItemResult {
                        source_path: remote_path_str.clone(),
                        destination_path: Some(path_to_string(&local_target)),
                        status: TransferItemStatus::Skipped,
                        error: None,
                        warnings: Vec::new(),
                    });
                    let _ = progress.finish_step();
                    continue;
                }
                UploadConflictPolicy::Fail => {
                    items.push(TransferItemResult {
                        source_path: remote_path_str.clone(),
                        destination_path: Some(path_to_string(&local_target)),
                        status: TransferItemStatus::Failed,
                        error: Some(format!(
                            "local path already exists: {}",
                            path_to_string(&local_target)
                        )),
                        warnings: Vec::new(),
                    });
                    let _ = progress.finish_step();
                    continue;
                }
                UploadConflictPolicy::Replace | UploadConflictPolicy::Overwrite => {}
            }
        }
        let download_res = system_openssh_download_entry(
            &client,
            remote_path,
            &local_target,
            &cancel_flag,
            &mut |chunk| {
                let _ = progress.advance_bytes(chunk);
            },
        );
        let _ = progress.finish_step();
        match download_res {
            Ok(()) => items.push(TransferItemResult {
                source_path: remote_path_str.clone(),
                destination_path: Some(path_to_string(&local_target)),
                status: TransferItemStatus::Completed,
                error: None,
                warnings: Vec::new(),
            }),
            Err(error) => items.push(TransferItemResult {
                source_path: remote_path_str.clone(),
                destination_path: Some(path_to_string(&local_target)),
                status: TransferItemStatus::Failed,
                error: Some(remote_fs_error_message(&error)),
                warnings: Vec::new(),
            }),
        }
    }
    let _ = progress.set_current_path(None);
    Ok(TransferBatchResult { items })
}

fn system_openssh_download_entry(
    client: &crate::system_ssh::sftp::SystemOpenSshSftpClient,
    remote_path: &Path,
    local_path: &Path,
    cancel_flag: &AtomicBool,
    on_chunk: &mut dyn FnMut(u64),
) -> Result<(), RemoteFsError> {
    let stat = client.lstat(remote_path, Some(cancel_flag))?;
    match kind_from_permissions(stat.perm) {
        RemoteFileKind::Directory => {
            fs::create_dir_all(local_path).map_err(|error| RemoteFsError::Other {
                message: format!("failed to create local directory: {error}"),
            })?;
            for (child_remote, _) in client.readdir(remote_path, Some(cancel_flag))? {
                let child_name = child_remote
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default();
                if !crate::system_ssh::sftp::is_safe_sftp_entry_name(child_name) {
                    continue;
                }
                system_openssh_download_entry(
                    client,
                    &child_remote,
                    &local_path.join(child_name),
                    cancel_flag,
                    on_chunk,
                )?;
            }
            Ok(())
        }
        RemoteFileKind::File => {
            if let Some(parent) = local_path.parent() {
                fs::create_dir_all(parent).map_err(|error| RemoteFsError::Other {
                    message: format!("failed to create local parent directory: {error}"),
                })?;
            }
            let mut local_file =
                fs::File::create(local_path).map_err(|error| RemoteFsError::Other {
                    message: format!("failed to create local file for download: {error}"),
                })?;
            client.download_to_writer(remote_path, &mut local_file, Some(cancel_flag), on_chunk)?;
            Ok(())
        }
        RemoteFileKind::Symlink => Err(RemoteFsError::Other {
            message: format!(
                "refusing to download symbolic link: {}",
                path_to_string(remote_path)
            ),
        }),
        RemoteFileKind::Other => Err(RemoteFsError::Other {
            message: format!(
                "unsupported remote file type for download: {}",
                path_to_string(remote_path)
            ),
        }),
    }
}

#[cfg(test)]
mod tests {
    include!("tests/remote_fs.rs");
}
