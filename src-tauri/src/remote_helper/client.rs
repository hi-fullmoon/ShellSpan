use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::models::{
    RemoteConnectionRequest, RemoteHelperListenPort, RemoteHelperMode, RemoteHelperState,
    SshTransportMode,
};
use crate::remote_helper::deploy::{
    deploy_remote_helper, helper_connection_key, probe_remote_helper_status, shell_quote,
};

const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT: Duration = Duration::from_secs(20);
const HELPER_IDLE_REAP_MS: u64 = 5 * 60 * 1000;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum HelperIncomingFrame {
    Response {
        id: u64,
        ok: bool,
        #[serde(default)]
        result: Option<Value>,
        #[serde(default)]
        error: Option<HelperRpcError>,
    },
    Event {
        topic: String,
        payload: Value,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HelperRpcError {
    code: String,
    message: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) struct HelperHealthSnapshot {
    pub(crate) collected_at_ms: u64,
    pub(crate) platform: String,
    pub(crate) hostname: String,
    pub(crate) uptime_seconds: u64,
    pub(crate) load_average: [f64; 3],
    pub(crate) cpu_usage_percent: f64,
    pub(crate) memory_total_bytes: u64,
    pub(crate) memory_used_bytes: u64,
    pub(crate) memory_available_bytes: u64,
    pub(crate) disk_mount: String,
    pub(crate) disk_total_bytes: u64,
    pub(crate) disk_used_bytes: u64,
    pub(crate) disk_available_bytes: u64,
    pub(crate) network_rx_bytes: u64,
    pub(crate) network_tx_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HelperSearchMatch {
    pub(crate) path: String,
    pub(crate) line: usize,
    pub(crate) column: usize,
    pub(crate) text: String,
    #[serde(default)]
    pub(crate) context_before: Vec<String>,
    #[serde(default)]
    pub(crate) context_after: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) struct HelperStatResult {
    pub(crate) exists: bool,
    #[serde(default)]
    pub(crate) kind: Option<String>,
    #[serde(default)]
    pub(crate) size: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct HelperCompressedChunkResult {
    raw_bytes: usize,
    total_size: u64,
    eof: bool,
    chunk_sha256: String,
    data_zstd_base64: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) struct HelperSearchResult {
    pub(crate) matches: Vec<HelperSearchMatch>,
    pub(crate) files_scanned: usize,
    pub(crate) truncated: bool,
}

type PendingSlot = Arc<(Mutex<Option<Result<Value, String>>>, Condvar)>;
pub(crate) type PortEventHandler = Arc<dyn Fn(Vec<RemoteHelperListenPort>) + Send + Sync>;

struct HelperStreamHandles {
    reader: Box<dyn Read + Send>,
    writer: Box<dyn Write + Send>,
    child: Option<Child>,
    builtin_guard: Option<crate::execution::SshExecutionSession>,
}

struct HelperTransport {
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Option<Child>>,
    // Keeps ssh2 session alive for the lifetime of the channel when using Builtin mode.
    _builtin_guard: Mutex<Option<crate::execution::SshExecutionSession>>,
}

pub(crate) struct RemoteHelperClient {
    transport: Arc<HelperTransport>,
    next_id: AtomicU64,
    pending: Arc<Mutex<HashMap<u64, PendingSlot>>>,
    alive: Arc<AtomicBool>,
    last_activity_ms: AtomicU64,
    has_port_subscription: AtomicBool,
    port_handler: Arc<Mutex<Option<PortEventHandler>>>,
}

impl RemoteHelperClient {
    pub(crate) fn connect(
        connection: &RemoteConnectionRequest,
        known_hosts: &Path,
        remote_path: &str,
    ) -> Result<Arc<Self>, String> {
        let cmd = format!("{} stdio", shell_quote(remote_path));
        let alive = Arc::new(AtomicBool::new(true));
        let HelperStreamHandles {
            reader,
            writer,
            child,
            builtin_guard,
        } = match connection.transport_mode {
            SshTransportMode::SystemOpenSsh => {
                let binary = crate::system_ssh::binary::discover_system_ssh().ok_or_else(|| {
                    "System OpenSSH client (`ssh`) was not found on this machine".to_string()
                })?;
                let target =
                    crate::system_ssh::args::SystemSshTarget::from_remote_request(connection)?;
                let socket = crate::system_ssh::ControlMasterManager::global()
                    .socket_path_for(&binary.path, &target);
                let mut args = crate::system_ssh::args::build_ssh_args(
                    &target,
                    crate::system_ssh::args::SystemSshCommandKind::NonInteractiveExec,
                    socket.as_deref(),
                    None,
                )?;
                args.push(std::ffi::OsString::from(&cmd));
                let mut child = Command::new(&binary.path)
                    .args(&args)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|err| format!("failed to spawn remote helper over ssh: {err}"))?;
                let stdin = child
                    .stdin
                    .take()
                    .ok_or_else(|| "missing stdin on remote helper ssh process".to_string())?;
                let stdout = child
                    .stdout
                    .take()
                    .ok_or_else(|| "missing stdout on remote helper ssh process".to_string())?;
                HelperStreamHandles {
                    reader: Box::new(stdout),
                    writer: Box::new(stdin),
                    child: Some(child),
                    builtin_guard: None,
                }
            }
            SshTransportMode::Builtin => {
                let connected =
                    crate::execution::open_ssh_execution_session(connection, known_hosts)
                        .map_err(|err| err.message)?;
                connected.target.set_timeout(0);
                let mut channel = connected
                    .target
                    .channel_session()
                    .map_err(|err| format!("failed to open SSH channel for helper: {err}"))?;
                crate::execution::start_ssh_exec_channel(&mut channel, &cmd)
                    .map_err(|err| format!("failed to launch remote helper stdio: {err}"))?;
                // Non-blocking mode is mandatory because reader and writer share
                // the same ssh2::Channel mutex; blocking read would deadlock writes.
                connected.target.set_blocking(false);
                let shared_channel = Arc::new(Mutex::new(channel));
                let reader = BuiltinChannelReader {
                    channel: shared_channel.clone(),
                    alive: alive.clone(),
                };
                let writer = BuiltinChannelWriter {
                    channel: shared_channel,
                };
                HelperStreamHandles {
                    reader: Box::new(reader),
                    writer: Box::new(writer),
                    child: None,
                    builtin_guard: Some(connected),
                }
            }
        };

        let pending: Arc<Mutex<HashMap<u64, PendingSlot>>> = Arc::new(Mutex::new(HashMap::new()));
        let port_handler: Arc<Mutex<Option<PortEventHandler>>> = Arc::new(Mutex::new(None));

        let client = Arc::new(Self {
            transport: Arc::new(HelperTransport {
                writer: Mutex::new(writer),
                child: Mutex::new(child),
                _builtin_guard: Mutex::new(builtin_guard),
            }),
            next_id: AtomicU64::new(1),
            pending: pending.clone(),
            alive: alive.clone(),
            last_activity_ms: AtomicU64::new(now_epoch_ms()),
            has_port_subscription: AtomicBool::new(false),
            port_handler: port_handler.clone(),
        });

        spawn_reader_thread(reader, pending, alive, port_handler);

        // Verify handshake immediately.
        let hello = client.call("hello", json!({}), Duration::from_secs(10))?;
        let proto = hello
            .get("protocolVersion")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        if proto != 1 {
            client.shutdown();
            return Err(format!(
                "unsupported remote helper protocol version: {proto}"
            ));
        }

        Ok(client)
    }

    pub(crate) fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Relaxed)
    }

    pub(crate) fn is_idle_expired(&self, now_ms: u64) -> bool {
        if self.has_port_subscription.load(Ordering::Relaxed) {
            return false;
        }
        let last = self.last_activity_ms.load(Ordering::Relaxed);
        now_ms.saturating_sub(last) >= HELPER_IDLE_REAP_MS
    }

    fn touch(&self) {
        self.last_activity_ms
            .store(now_epoch_ms(), Ordering::Relaxed);
    }

    pub(crate) fn set_port_event_handler(&self, handler: PortEventHandler) {
        if let Ok(mut guard) = self.port_handler.lock() {
            *guard = Some(handler);
        }
    }

    pub(crate) fn call(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        if !self.is_alive() {
            return Err("remote helper stream is closed".to_string());
        }
        self.touch();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let slot: PendingSlot = Arc::new((Mutex::new(None), Condvar::new()));
        {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| "helper pending lock poisoned".to_string())?;
            map.insert(id, slot.clone());
        }

        let frame = json!({
            "type": "request",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(err) = self.send_json(&frame) {
            if let Ok(mut map) = self.pending.lock() {
                map.remove(&id);
            }
            self.alive.store(false, Ordering::SeqCst);
            return Err(err);
        }

        let deadline = Instant::now() + timeout;
        let (lock, cvar) = &*slot;
        let mut guard = lock
            .lock()
            .map_err(|_| "helper response lock poisoned".to_string())?;
        while guard.is_none() {
            let now = Instant::now();
            if now >= deadline {
                drop(guard);
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                let _ = self.send_json(&json!({ "type": "cancel", "targetId": id }));
                return Err(format!("remote helper RPC `{method}` timed out"));
            }
            let wait = deadline.saturating_duration_since(now);
            let (next_guard, _) = cvar
                .wait_timeout(guard, wait)
                .map_err(|_| "helper condvar poisoned".to_string())?;
            guard = next_guard;
        }
        guard
            .take()
            .unwrap_or_else(|| Err("remote helper returned empty response".to_string()))
    }

    pub(crate) fn health_snapshot(&self) -> Result<HelperHealthSnapshot, String> {
        let val = self.call("proc.health_snapshot", json!({}), DEFAULT_RPC_TIMEOUT)?;
        serde_json::from_value(val)
            .map_err(|err| format!("invalid remote helper health snapshot: {err}"))
    }

    pub(crate) fn search_text(
        &self,
        root: &str,
        query: &str,
        regex: bool,
        case_sensitive: bool,
        context_lines: usize,
        max_matches: usize,
        include_hidden: bool,
    ) -> Result<HelperSearchResult, String> {
        let val = self.call(
            "fs.search",
            json!({
                "root": root,
                "query": query,
                "regex": regex,
                "caseSensitive": case_sensitive,
                "contextLines": context_lines,
                "maxMatches": max_matches,
                "includeHidden": include_hidden,
            }),
            Duration::from_secs(30),
        )?;
        serde_json::from_value(val)
            .map_err(|err| format!("invalid remote helper search result: {err}"))
    }

    pub(crate) fn subscribe_ports(&self, interval_ms: u64) -> Result<(), String> {
        let _ = self.call(
            "proc.subscribe_ports",
            json!({ "intervalMs": interval_ms }),
            Duration::from_secs(10),
        )?;
        self.has_port_subscription.store(true, Ordering::Relaxed);
        Ok(())
    }

    pub(crate) fn fs_stat(
        &self,
        path: &str,
        follow_symlinks: bool,
    ) -> Result<HelperStatResult, String> {
        let val = self.call(
            "fs.stat",
            json!({
                "path": path,
                "followSymlinks": follow_symlinks,
                "includeSha256": false,
            }),
            DEFAULT_RPC_TIMEOUT,
        )?;
        serde_json::from_value(val)
            .map_err(|err| format!("invalid remote helper stat result: {err}"))
    }

    pub(crate) fn download_file_zstd(
        &self,
        remote_path: &str,
        writer: &mut dyn Write,
        cancel: &AtomicBool,
        on_chunk: &mut dyn FnMut(u64),
    ) -> Result<u64, String> {
        let mut offset = 0_u64;
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err("download cancelled".to_string());
            }
            let val = self.call(
                "transfer.read_zstd",
                json!({
                    "path": remote_path,
                    "offset": offset,
                    "maxBytes": 512 * 1024,
                    "compressionLevel": 3,
                }),
                Duration::from_secs(45),
            )?;
            let chunk: HelperCompressedChunkResult = serde_json::from_value(val)
                .map_err(|err| format!("invalid zstd chunk response: {err}"))?;
            let compressed = base64::engine::general_purpose::STANDARD
                .decode(&chunk.data_zstd_base64)
                .map_err(|err| format!("invalid zstd chunk base64: {err}"))?;
            let raw = zstd::stream::decode_all(io::Cursor::new(&compressed))
                .map_err(|err| format!("failed to decompress zstd chunk: {err}"))?;
            let actual_sha = hex::encode(Sha256::digest(&raw));
            if !actual_sha.eq_ignore_ascii_case(&chunk.chunk_sha256) {
                return Err(format!(
                    "zstd download chunk SHA-256 mismatch at offset {offset}"
                ));
            }
            if !raw.is_empty() {
                writer
                    .write_all(&raw)
                    .map_err(|err| format!("failed to write downloaded bytes: {err}"))?;
                let len = raw.len() as u64;
                offset += len;
                on_chunk(len);
            }
            if chunk.eof || raw.is_empty() {
                break;
            }
        }
        writer
            .flush()
            .map_err(|err| format!("failed to flush downloaded file: {err}"))?;
        Ok(offset)
    }

    #[allow(dead_code)]
    pub(crate) fn upload_file_zstd(
        &self,
        remote_path: &str,
        raw_bytes: &[u8],
        mode: Option<u32>,
    ) -> Result<u64, String> {
        if raw_bytes.len() > 16 * 1024 * 1024 {
            return Err("payload exceeds single-shot zstd upload limit".to_string());
        }
        let compressed = zstd::bulk::compress(raw_bytes, 3)
            .map_err(|err| format!("failed to zstd-compress upload payload: {err}"))?;
        let expected_sha = hex::encode(Sha256::digest(raw_bytes));
        let val = self.call(
            "transfer.write_zstd",
            json!({
                "path": remote_path,
                "dataZstdBase64": base64::engine::general_purpose::STANDARD.encode(&compressed),
                "expectedRawSha256": expected_sha,
                "createParents": false,
                "mode": mode,
            }),
            Duration::from_secs(60),
        )?;
        Ok(val
            .get("bytesWritten")
            .and_then(|v| v.as_u64())
            .unwrap_or(raw_bytes.len() as u64))
    }

    pub(crate) fn shutdown(&self) {
        self.alive.store(false, Ordering::SeqCst);
        // Terminate child / release SSH session directly rather than blocking
        // Drop on a potentially dead socket; EOF on stdin causes `stdio` to exit cleanly.
        if let Ok(mut child_guard) = self.transport.child.lock() {
            if let Some(mut child) = child_guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        if let Ok(mut builtin_guard) = self.transport._builtin_guard.lock() {
            let _ = builtin_guard.take();
        }
        fail_all_pending(&self.pending, "remote helper closed");
    }

    fn send_json(&self, value: &Value) -> Result<(), String> {
        let payload = serde_json::to_vec(value)
            .map_err(|err| format!("failed to serialize helper frame: {err}"))?;
        if payload.len() > MAX_FRAME_BYTES {
            return Err("helper request exceeds maximum frame size".to_string());
        }
        let len = (payload.len() as u32).to_be_bytes();
        let mut writer = self
            .transport
            .writer
            .lock()
            .map_err(|_| "helper writer lock poisoned".to_string())?;
        writer
            .write_all(&len)
            .and_then(|_| writer.write_all(&payload))
            .and_then(|_| writer.flush())
            .map_err(|err| format!("failed to write remote helper frame: {err}"))
    }
}

impl Drop for RemoteHelperClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

struct BuiltinChannelReader {
    channel: Arc<Mutex<ssh2::Channel>>,
    alive: Arc<AtomicBool>,
}

impl Read for BuiltinChannelReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            if !self.alive.load(Ordering::Relaxed) {
                return Ok(0);
            }
            let res = {
                let mut ch = self
                    .channel
                    .lock()
                    .map_err(|_| io::Error::other("ssh channel lock poisoned"))?;
                ch.read(buf)
            };
            match res {
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                other => return other,
            }
        }
    }
}

struct BuiltinChannelWriter {
    channel: Arc<Mutex<ssh2::Channel>>,
}

impl Write for BuiltinChannelWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let res = {
                let mut ch = self
                    .channel
                    .lock()
                    .map_err(|_| io::Error::other("ssh channel lock poisoned"))?;
                ch.write(buf)
            };
            match res {
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return Err(io::Error::new(
                            io::ErrorKind::TimedOut,
                            "timed out writing to ssh helper channel",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                other => return other,
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let res = {
                let mut ch = self
                    .channel
                    .lock()
                    .map_err(|_| io::Error::other("ssh channel lock poisoned"))?;
                ch.flush()
            };
            match res {
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return Err(io::Error::new(
                            io::ErrorKind::TimedOut,
                            "timed out flushing ssh helper channel",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                other => return other,
            }
        }
    }
}

fn spawn_reader_thread(
    mut reader: Box<dyn Read + Send>,
    pending: Arc<Mutex<HashMap<u64, PendingSlot>>>,
    alive: Arc<AtomicBool>,
    port_handler: Arc<Mutex<Option<PortEventHandler>>>,
) {
    std::thread::spawn(move || {
        loop {
            let mut len_buf = [0_u8; 4];
            if reader.read_exact(&mut len_buf).is_err() {
                break;
            }
            let len = u32::from_be_bytes(len_buf) as usize;
            if len == 0 || len > MAX_FRAME_BYTES {
                break;
            }
            let mut payload = vec![0_u8; len];
            if reader.read_exact(&mut payload).is_err() {
                break;
            }
            let Ok(frame) = serde_json::from_slice::<HelperIncomingFrame>(&payload) else {
                continue;
            };
            match frame {
                HelperIncomingFrame::Response {
                    id,
                    ok,
                    result,
                    error,
                } => {
                    let slot = pending.lock().ok().and_then(|mut map| map.remove(&id));
                    if let Some(slot) = slot {
                        let outcome = if ok {
                            Ok(result.unwrap_or(Value::Null))
                        } else {
                            let msg = error
                                .map(|e| format!("{}: {}", e.code, e.message))
                                .unwrap_or_else(|| "remote helper error".to_string());
                            Err(msg)
                        };
                        let (lock, cvar) = &*slot;
                        if let Ok(mut guard) = lock.lock() {
                            *guard = Some(outcome);
                            cvar.notify_one();
                        }
                    }
                }
                HelperIncomingFrame::Event { topic, payload } => {
                    if topic == "proc.listen_ports" {
                        if let Some(ports_val) = payload.get("ports") {
                            if let Ok(ports) = serde_json::from_value::<Vec<RemoteHelperListenPort>>(
                                ports_val.clone(),
                            ) {
                                let handler = port_handler.lock().ok().and_then(|g| g.clone());
                                if let Some(cb) = handler {
                                    cb(ports);
                                }
                            }
                        }
                    }
                }
            }
        }
        alive.store(false, Ordering::SeqCst);
        fail_all_pending(&pending, "remote helper disconnected");
    });
}

fn fail_all_pending(pending: &Arc<Mutex<HashMap<u64, PendingSlot>>>, reason: &str) {
    let entries: Vec<PendingSlot> = pending
        .lock()
        .map(|mut map| map.drain().map(|(_, v)| v).collect())
        .unwrap_or_default();
    for slot in entries {
        let (lock, cvar) = &*slot;
        if let Ok(mut guard) = lock.lock() {
            *guard = Some(Err(reason.to_string()));
            cvar.notify_one();
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct RemoteHelperManager {
    clients: Arc<Mutex<HashMap<String, Arc<RemoteHelperClient>>>>,
    connect_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    resource_dir: Arc<Mutex<Option<std::path::PathBuf>>>,
    reaper_started: Arc<AtomicBool>,
}

impl RemoteHelperManager {
    pub(crate) fn global() -> &'static Self {
        static INSTANCE: OnceLock<RemoteHelperManager> = OnceLock::new();
        INSTANCE.get_or_init(Self::default)
    }

    pub(crate) fn set_resource_dir(&self, dir: std::path::PathBuf) {
        if let Ok(mut guard) = self.resource_dir.lock() {
            *guard = Some(dir);
        }
    }

    pub(crate) fn default_resource_dir(&self) -> Option<std::path::PathBuf> {
        self.resource_dir.lock().ok().and_then(|g| g.clone())
    }

    pub(crate) fn spawn_reaper(&self) {
        if self.reaper_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let manager = self.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(60));
            manager.reap_idle();
        });
    }

    pub(crate) fn reap_idle(&self) {
        let now_ms = now_epoch_ms();
        let expired: Vec<Arc<RemoteHelperClient>> = {
            let Ok(mut guard) = self.clients.lock() else {
                return;
            };
            let mut to_close = Vec::new();
            guard.retain(|_, client| {
                if !client.is_alive() || client.is_idle_expired(now_ms) {
                    to_close.push(client.clone());
                    false
                } else {
                    true
                }
            });
            to_close
        };
        for client in expired {
            client.shutdown();
        }
    }

    fn connect_lock_for(&self, key: &str) -> Arc<Mutex<()>> {
        if let Ok(mut locks) = self.connect_locks.lock() {
            locks
                .entry(key.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        } else {
            Arc::new(Mutex::new(()))
        }
    }

    pub(crate) fn get_live(
        &self,
        connection: &RemoteConnectionRequest,
    ) -> Option<Arc<RemoteHelperClient>> {
        if connection.remote_helper_mode != RemoteHelperMode::Enabled {
            return None;
        }
        let key = helper_connection_key(connection);
        let mut guard = self.clients.lock().ok()?;
        if let Some(existing) = guard.get(&key) {
            if existing.is_alive() {
                existing.touch();
                return Some(existing.clone());
            }
            guard.remove(&key);
        }
        None
    }

    pub(crate) fn ensure_connected(
        &self,
        connection: &RemoteConnectionRequest,
        known_hosts: &Path,
        resource_dir: Option<&Path>,
        auto_deploy: bool,
    ) -> Result<Arc<RemoteHelperClient>, String> {
        if connection.remote_helper_mode != RemoteHelperMode::Enabled {
            return Err("remote helper is disabled for this profile".to_string());
        }
        if let Some(live) = self.get_live(connection) {
            return Ok(live);
        }
        let key = helper_connection_key(connection);
        let key_lock = self.connect_lock_for(&key);
        let _connect_guard = key_lock
            .lock()
            .map_err(|_| "remote helper connect lock poisoned".to_string())?;
        // Double-check after acquiring per-connection lock to avoid duplicate stdio processes.
        if let Some(live) = self.get_live(connection) {
            return Ok(live);
        }
        let stored_res = self.default_resource_dir();
        let effective_res = resource_dir.or(stored_res.as_deref());
        let status = probe_remote_helper_status(connection, known_hosts, effective_res);
        let remote_path = match status.state {
            RemoteHelperState::Ready => status
                .remote_path
                .ok_or_else(|| "remote helper path missing".to_string())?,
            RemoteHelperState::NotInstalled if auto_deploy => {
                let deployed = deploy_remote_helper(connection, known_hosts, effective_res)?;
                deployed
                    .remote_path
                    .ok_or_else(|| "deployed remote helper path missing".to_string())?
            }
            other => {
                return Err(status
                    .message
                    .unwrap_or_else(|| format!("remote helper unavailable ({other:?})")));
            }
        };
        let client = RemoteHelperClient::connect(connection, known_hosts, &remote_path)?;
        let replaced = self
            .clients
            .lock()
            .ok()
            .and_then(|mut guard| guard.insert(key, client.clone()));
        if let Some(old) = replaced {
            old.shutdown();
        }
        Ok(client)
    }

    pub(crate) fn close_for_key(&self, key: &str) {
        let client = self.clients.lock().ok().and_then(|mut g| g.remove(key));
        if let Some(c) = client {
            c.shutdown();
        }
    }

    pub(crate) fn close_for_connection(&self, connection: &RemoteConnectionRequest) {
        let key = helper_connection_key(connection);
        self.close_for_key(&key);
    }

    pub(crate) fn close_for_profile_row(&self, profile: &crate::models::ProfileRow) {
        let key = crate::remote_helper::deploy::helper_connection_key_from_profile(profile);
        self.close_for_key(&key);
    }

    pub(crate) fn close_all(&self) {
        let clients: Vec<Arc<RemoteHelperClient>> = self
            .clients
            .lock()
            .map(|mut g| g.drain().map(|(_, v)| v).collect())
            .unwrap_or_default();
        for c in clients {
            c.shutdown();
        }
    }
}
