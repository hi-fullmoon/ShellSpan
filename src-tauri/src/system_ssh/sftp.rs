use std::collections::HashMap;
use std::future::Future;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use russh_sftp::{
    client::{error::Error as ClientError, RawSftpSession},
    protocol::{FileAttributes, OpenFlags, StatusCode},
};
use ssh2::FileStat;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf};
use tokio::runtime::Runtime;

use crate::models::{RemoteConnectionRequest, RemoteFsError};

use super::args::{build_ssh_args, SystemSshCommandKind, SystemSshTarget};
use super::binary::discover_system_ssh;
use super::exec::format_transport_stderr;
use super::ControlMasterManager;

const SFTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const SFTP_OP_TIMEOUT: Duration = Duration::from_secs(60);
const SFTP_IO_CHUNK: usize = 32 * 1024;
const SYSTEM_SFTP_POOL_IDLE_TTL: Duration = Duration::from_secs(180);
const SYSTEM_SFTP_POOL_MAX_ENTRIES: usize = 16;

struct StdioSftpStream {
    reader: DuplexStream,
    writer: DuplexStream,
}

impl AsyncRead for StdioSftpStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.reader).poll_read(cx, buf)
    }
}

impl AsyncWrite for StdioSftpStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.writer).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.writer).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.writer).poll_shutdown(cx)
    }
}

pub(crate) struct SystemOpenSshSftpClient {
    runtime: Runtime,
    sftp: RawSftpSession,
    child: Child,
    stderr_buf: Arc<Mutex<String>>,
}

impl Drop for SystemOpenSshSftpClient {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl SystemOpenSshSftpClient {
    pub(crate) fn connect(
        request: &RemoteConnectionRequest,
        control_masters: &ControlMasterManager,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<Self, RemoteFsError> {
        if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(RemoteFsError::Other {
                message: "SFTP operation cancelled".to_string(),
            });
        }
        let binary = discover_system_ssh().ok_or_else(|| RemoteFsError::Other {
            message: "System OpenSSH client (`ssh`) was not found on this machine".to_string(),
        })?;
        let target = SystemSshTarget::from_remote_request(request)
            .map_err(|message| RemoteFsError::Other { message })?;
        let control_socket = control_masters.socket_path_for(&binary.path, &target);
        let args = build_ssh_args(
            &target,
            SystemSshCommandKind::SftpSubsystem,
            control_socket.as_deref(),
            None,
        )
        .map_err(|message| RemoteFsError::Other { message })?;

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()
            .map_err(|error| RemoteFsError::Other {
                message: format!("failed to create OpenSSH SFTP runtime: {error}"),
            })?;

        let mut cmd = Command::new(&binary.path);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|error| RemoteFsError::Other {
            message: format!("failed to launch system OpenSSH SFTP: {error}"),
        })?;
        let mut child_stdin = child.stdin.take().ok_or_else(|| RemoteFsError::Other {
            message: "system OpenSSH SFTP stdin unavailable".to_string(),
        })?;
        let mut child_stdout = child.stdout.take().ok_or_else(|| RemoteFsError::Other {
            message: "system OpenSSH SFTP stdout unavailable".to_string(),
        })?;
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        if let Some(mut stderr) = child.stderr.take() {
            let stderr_sink = Arc::clone(&stderr_buf);
            std::thread::spawn(move || {
                let mut buf = [0_u8; 4096];
                let mut total = 0_usize;
                while let Ok(n) = stderr.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    if total < 8192 {
                        let take = n.min(8192 - total);
                        if let Ok(mut guard) = stderr_sink.lock() {
                            guard.push_str(&String::from_utf8_lossy(&buf[..take]));
                        }
                        total += take;
                    }
                }
            });
        }

        // Bridge std::process::Child stdio into tokio AsyncRead/AsyncWrite duplex pipes
        // without requiring tokio's optional `process` feature.
        let (mut to_sftp_tx, sftp_rx) = tokio::io::duplex(64 * 1024);
        let (sftp_tx, mut from_sftp_rx) = tokio::io::duplex(64 * 1024);
        let rt_handle = runtime.handle().clone();
        std::thread::spawn(move || {
            let mut buf = [0_u8; 32 * 1024];
            loop {
                match child_stdout.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if rt_handle.block_on(to_sftp_tx.write_all(&buf[..n])).is_err() {
                            break;
                        }
                    }
                }
            }
            let _ = rt_handle.block_on(to_sftp_tx.shutdown());
        });
        let rt_handle_write = runtime.handle().clone();
        std::thread::spawn(move || {
            let mut buf = [0_u8; 32 * 1024];
            loop {
                match rt_handle_write.block_on(from_sftp_rx.read(&mut buf)) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if child_stdin.write_all(&buf[..n]).is_err() || child_stdin.flush().is_err()
                        {
                            break;
                        }
                    }
                }
            }
        });

        let sftp = runtime.block_on(async {
            RawSftpSession::new(StdioSftpStream {
                reader: sftp_rx,
                writer: sftp_tx,
            })
        });

        let init_result = runtime.block_on(async {
            let deadline = tokio::time::Instant::now() + SFTP_CONNECT_TIMEOUT;
            let fut = sftp.init();
            tokio::pin!(fut);
            loop {
                if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                    return Err(RemoteFsError::Other {
                        message: "SFTP operation cancelled".to_string(),
                    });
                }
                tokio::select! {
                    res = &mut fut => {
                        return res.map(|_| ()).map_err(|error| RemoteFsError::Other {
                            message: format!("SFTP initialization failed: {error}"),
                        });
                    }
                    _ = tokio::time::sleep(Duration::from_millis(40)) => {
                        if tokio::time::Instant::now() >= deadline {
                            return Err(RemoteFsError::Other {
                                message: "timed out initializing system OpenSSH SFTP subsystem".to_string(),
                            });
                        }
                    }
                }
            }
        });

        if let Err(error) = init_result {
            let _ = child.kill();
            let _ = child.wait();
            std::thread::sleep(Duration::from_millis(30));
            let stderr_text = stderr_buf
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default();
            if !stderr_text.trim().is_empty() {
                return Err(RemoteFsError::Other {
                    message: format_transport_stderr(&stderr_text),
                });
            }
            return Err(error);
        }

        Ok(Self {
            runtime,
            sftp,
            child,
            stderr_buf,
        })
    }

    pub(crate) fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn run_op<T>(
        &self,
        cancel_flag: Option<&AtomicBool>,
        fut: impl Future<Output = Result<T, ClientError>>,
    ) -> Result<T, RemoteFsError> {
        self.runtime.block_on(async {
            let deadline = tokio::time::Instant::now() + SFTP_OP_TIMEOUT;
            tokio::pin!(fut);
            loop {
                if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                    return Err(RemoteFsError::Other {
                        message: "SFTP operation cancelled".to_string(),
                    });
                }
                tokio::select! {
                    res = &mut fut => {
                        return res.map_err(|error| self.map_sftp_error(error));
                    }
                    _ = tokio::time::sleep(Duration::from_millis(40)) => {
                        if tokio::time::Instant::now() >= deadline {
                            return Err(RemoteFsError::Other {
                                message: "system OpenSSH SFTP operation timed out".to_string(),
                            });
                        }
                    }
                }
            }
        })
    }

    fn map_sftp_error(&self, error: ClientError) -> RemoteFsError {
        match error {
            ClientError::Status(status) => RemoteFsError::Other {
                message: match status.status_code {
                    StatusCode::NoSuchFile => {
                        format!("remote path not found: {}", status.error_message)
                    }
                    StatusCode::PermissionDenied => {
                        format!("permission denied: {}", status.error_message)
                    }
                    _ => format!(
                        "SFTP error ({:?}): {}",
                        status.status_code, status.error_message
                    ),
                },
            },
            other => {
                let stderr_text = self
                    .stderr_buf
                    .lock()
                    .map(|guard| guard.clone())
                    .unwrap_or_default();
                if !stderr_text.trim().is_empty() {
                    RemoteFsError::Other {
                        message: format!(
                            "ssh transport disconnected: {}",
                            format_transport_stderr(&stderr_text)
                        ),
                    }
                } else {
                    RemoteFsError::Other {
                        message: format!("ssh transport disconnected: {other}"),
                    }
                }
            }
        }
    }

    fn run_op_allow_eof<T>(
        &self,
        cancel_flag: Option<&AtomicBool>,
        fut: impl Future<Output = Result<T, ClientError>>,
    ) -> Result<Option<T>, RemoteFsError> {
        self.runtime.block_on(async {
            let deadline = tokio::time::Instant::now() + SFTP_OP_TIMEOUT;
            tokio::pin!(fut);
            loop {
                if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                    return Err(RemoteFsError::Other {
                        message: "SFTP operation cancelled".to_string(),
                    });
                }
                tokio::select! {
                    res = &mut fut => {
                        return match res {
                            Ok(val) => Ok(Some(val)),
                            Err(ClientError::Status(status))
                                if status.status_code == StatusCode::Eof =>
                            {
                                Ok(None)
                            }
                            Err(error) => Err(self.map_sftp_error(error)),
                        };
                    }
                    _ = tokio::time::sleep(Duration::from_millis(40)) => {
                        if tokio::time::Instant::now() >= deadline {
                            return Err(RemoteFsError::Other {
                                message: "system OpenSSH SFTP operation timed out".to_string(),
                            });
                        }
                    }
                }
            }
        })
    }

    pub(crate) fn realpath(
        &self,
        path: &Path,
        cancel: Option<&AtomicBool>,
    ) -> Result<PathBuf, RemoteFsError> {
        let name = self.run_op(cancel, self.sftp.realpath(path_str(path)?))?;
        let first = name.files.first().ok_or_else(|| RemoteFsError::Other {
            message: "SFTP realpath returned no entry".to_string(),
        })?;
        Ok(PathBuf::from(&first.filename))
    }

    pub(crate) fn stat(
        &self,
        path: &Path,
        cancel: Option<&AtomicBool>,
    ) -> Result<FileStat, RemoteFsError> {
        let attrs = self.run_op(cancel, self.sftp.stat(path_str(path)?))?.attrs;
        Ok(to_file_stat(&attrs))
    }

    pub(crate) fn lstat(
        &self,
        path: &Path,
        cancel: Option<&AtomicBool>,
    ) -> Result<FileStat, RemoteFsError> {
        let attrs = self.run_op(cancel, self.sftp.lstat(path_str(path)?))?.attrs;
        Ok(to_file_stat(&attrs))
    }

    pub(crate) fn readdir(
        &self,
        path: &Path,
        cancel: Option<&AtomicBool>,
    ) -> Result<Vec<(PathBuf, FileStat)>, RemoteFsError> {
        let handle = self
            .run_op(cancel, self.sftp.opendir(path_str(path)?))?
            .handle;
        let mut entries = Vec::new();
        let read_result = (|| {
            while let Some(name) =
                self.run_op_allow_eof(cancel, self.sftp.readdir(handle.clone()))?
            {
                for file in name.files {
                    if !is_safe_sftp_entry_name(&file.filename) {
                        continue;
                    }
                    let full = join_remote(path, &file.filename);
                    entries.push((full, to_file_stat(&file.attrs)));
                }
            }
            Ok(())
        })();
        let _ = self.run_op(None, self.sftp.close(handle));
        read_result?;
        Ok(entries)
    }

    pub(crate) fn mkdir(&self, path: &Path, mode: u32) -> Result<(), RemoteFsError> {
        let mut attrs = FileAttributes::empty();
        attrs.permissions = Some(mode);
        self.run_op(None, self.sftp.mkdir(path_str(path)?, attrs))?;
        Ok(())
    }

    pub(crate) fn rmdir(&self, path: &Path) -> Result<(), RemoteFsError> {
        self.run_op(None, self.sftp.rmdir(path_str(path)?))?;
        Ok(())
    }

    pub(crate) fn unlink(&self, path: &Path) -> Result<(), RemoteFsError> {
        self.run_op(None, self.sftp.remove(path_str(path)?))?;
        Ok(())
    }

    pub(crate) fn rename(&self, src: &Path, dst: &Path) -> Result<(), RemoteFsError> {
        self.run_op(None, self.sftp.rename(path_str(src)?, path_str(dst)?))?;
        Ok(())
    }

    pub(crate) fn setstat_permissions(&self, path: &Path, mode: u32) -> Result<(), RemoteFsError> {
        let mut attrs = FileAttributes::empty();
        attrs.permissions = Some(mode);
        self.run_op(None, self.sftp.setstat(path_str(path)?, attrs))?;
        Ok(())
    }

    pub(crate) fn create_empty_file(&self, path: &Path) -> Result<(), RemoteFsError> {
        let mut attrs = FileAttributes::empty();
        attrs.permissions = Some(0o644);
        let handle = self
            .run_op(
                None,
                self.sftp.open(
                    path_str(path)?,
                    OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE,
                    attrs,
                ),
            )?
            .handle;
        self.run_op(None, self.sftp.close(handle))?;
        Ok(())
    }

    pub(crate) fn read_file_bounded(
        &self,
        path: &Path,
        max_bytes: usize,
        cancel: Option<&AtomicBool>,
    ) -> Result<(Vec<u8>, bool, FileStat), RemoteFsError> {
        let stat = self.stat(path, cancel)?;
        let handle = self
            .run_op(
                cancel,
                self.sftp
                    .open(path_str(path)?, OpenFlags::READ, FileAttributes::empty()),
            )?
            .handle;
        let mut content = Vec::new();
        let mut truncated = false;
        let mut offset = 0_u64;
        let result = (|| {
            loop {
                if content.len() >= max_bytes {
                    // Check if there is at least 1 more byte to accurately report truncation.
                    match self.run_op(cancel, self.sftp.read(handle.clone(), offset, 1)) {
                        Ok(data) if !data.data.is_empty() => truncated = true,
                        _ => {}
                    }
                    break;
                }
                let want = SFTP_IO_CHUNK.min(max_bytes - content.len()) as u32;
                match self.run_op_allow_eof(cancel, self.sftp.read(handle.clone(), offset, want))? {
                    Some(data) => {
                        if data.data.is_empty() {
                            break;
                        }
                        offset += data.data.len() as u64;
                        content.extend_from_slice(&data.data);
                    }
                    None => break,
                }
            }
            Ok(())
        })();
        let _ = self.run_op(None, self.sftp.close(handle));
        result?;
        Ok((content, truncated, stat))
    }

    pub(crate) fn write_file_bytes(
        &self,
        path: &Path,
        bytes: &[u8],
        mode: Option<u32>,
    ) -> Result<FileStat, RemoteFsError> {
        let mut attrs = FileAttributes::empty();
        if let Some(perm) = mode {
            attrs.permissions = Some(perm);
        }
        let handle = self
            .run_op(
                None,
                self.sftp.open(
                    path_str(path)?,
                    OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
                    attrs,
                ),
            )?
            .handle;
        let write_result = (|| {
            let mut offset = 0_u64;
            for chunk in bytes.chunks(SFTP_IO_CHUNK) {
                self.run_op(
                    None,
                    self.sftp.write(handle.clone(), offset, chunk.to_vec()),
                )?;
                offset += chunk.len() as u64;
            }
            Ok(())
        })();
        let close_result = self.run_op(None, self.sftp.close(handle));
        write_result?;
        close_result?;
        self.stat(path, None)
    }

    pub(crate) fn download_to_writer(
        &self,
        path: &Path,
        writer: &mut dyn Write,
        cancel: Option<&AtomicBool>,
        on_chunk: &mut dyn FnMut(u64),
    ) -> Result<u64, RemoteFsError> {
        let handle = self
            .run_op(
                cancel,
                self.sftp
                    .open(path_str(path)?, OpenFlags::READ, FileAttributes::empty()),
            )?
            .handle;
        let mut offset = 0_u64;
        let result = (|| {
            while let Some(data) = self.run_op_allow_eof(
                cancel,
                self.sftp.read(handle.clone(), offset, SFTP_IO_CHUNK as u32),
            )? {
                if data.data.is_empty() {
                    break;
                }
                writer
                    .write_all(&data.data)
                    .map_err(|error| RemoteFsError::Other {
                        message: format!("failed to write downloaded file: {error}"),
                    })?;
                let len = data.data.len() as u64;
                offset += len;
                on_chunk(len);
            }
            writer.flush().map_err(|error| RemoteFsError::Other {
                message: format!("failed to flush downloaded file: {error}"),
            })?;
            Ok(offset)
        })();
        let _ = self.run_op(None, self.sftp.close(handle));
        result
    }

    pub(crate) fn upload_from_reader(
        &self,
        path: &Path,
        reader: &mut dyn Read,
        mode: Option<u32>,
        cancel: Option<&AtomicBool>,
        on_chunk: &mut dyn FnMut(u64),
    ) -> Result<u64, RemoteFsError> {
        let mut attrs = FileAttributes::empty();
        if let Some(perm) = mode {
            attrs.permissions = Some(perm);
        }
        let handle = self
            .run_op(
                cancel,
                self.sftp.open(
                    path_str(path)?,
                    OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
                    attrs,
                ),
            )?
            .handle;
        let mut offset = 0_u64;
        let mut buf = vec![0_u8; SFTP_IO_CHUNK];
        let result = (|| {
            loop {
                if cancel.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                    return Err(RemoteFsError::Other {
                        message: "upload cancelled".to_string(),
                    });
                }
                let count = reader
                    .read(&mut buf)
                    .map_err(|error| RemoteFsError::Other {
                        message: format!("failed to read local file: {error}"),
                    })?;
                if count == 0 {
                    break;
                }
                self.run_op(
                    cancel,
                    self.sftp
                        .write(handle.clone(), offset, buf[..count].to_vec()),
                )?;
                offset += count as u64;
                on_chunk(count as u64);
            }
            Ok(offset)
        })();
        let close_result = self.run_op(None, self.sftp.close(handle));
        let total = result?;
        close_result?;
        Ok(total)
    }

    pub(crate) fn delete_recursive(
        &self,
        path: &Path,
        cancel: Option<&AtomicBool>,
    ) -> Result<(), RemoteFsError> {
        if cancel.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(RemoteFsError::Other {
                message: "delete cancelled".to_string(),
            });
        }
        let stat = self.lstat(path, cancel)?;
        let is_dir = stat.perm.is_some_and(|perm| (perm & 0o170000) == 0o040000);
        if is_dir {
            for (child_path, _) in self.readdir(path, cancel)? {
                self.delete_recursive(&child_path, cancel)?;
            }
            self.rmdir(path)?;
        } else {
            self.unlink(path)?;
        }
        Ok(())
    }
}

struct PooledSystemSftp {
    client: Arc<Mutex<SystemOpenSshSftpClient>>,
    last_used: Instant,
}

static SYSTEM_SFTP_POOL: OnceLock<Mutex<HashMap<String, PooledSystemSftp>>> = OnceLock::new();

fn pool() -> &'static Mutex<HashMap<String, PooledSystemSftp>> {
    SYSTEM_SFTP_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn acquire_pooled_system_sftp(
    request: &RemoteConnectionRequest,
    control_masters: &ControlMasterManager,
    cancel: Option<&AtomicBool>,
) -> Result<Arc<Mutex<SystemOpenSshSftpClient>>, RemoteFsError> {
    let target = SystemSshTarget::from_remote_request(request)
        .map_err(|message| RemoteFsError::Other { message })?;
    let key = target.control_key();
    {
        let mut guard = pool()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = Instant::now();
        guard.retain(|_, entry| now.duration_since(entry.last_used) <= SYSTEM_SFTP_POOL_IDLE_TTL);
        if let Some(entry) = guard.get_mut(&key) {
            let alive = entry
                .client
                .lock()
                .map(|mut client| client.is_alive())
                .unwrap_or(false);
            if alive {
                entry.last_used = now;
                return Ok(Arc::clone(&entry.client));
            }
            guard.remove(&key);
        }
    }

    let created = Arc::new(Mutex::new(SystemOpenSshSftpClient::connect(
        request,
        control_masters,
        cancel,
    )?));
    {
        let mut guard = pool()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.len() >= SYSTEM_SFTP_POOL_MAX_ENTRIES {
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            }
        }
        guard.insert(
            key,
            PooledSystemSftp {
                client: Arc::clone(&created),
                last_used: Instant::now(),
            },
        );
    }
    Ok(created)
}

pub(crate) fn invalidate_pooled_system_sftp(request: &RemoteConnectionRequest) {
    let Ok(target) = SystemSshTarget::from_remote_request(request) else {
        return;
    };
    let key = target.control_key();
    if let Ok(mut guard) = pool().lock() {
        guard.remove(&key);
    }
}

pub(crate) fn clear_system_sftp_pool() {
    if let Ok(mut guard) = pool().lock() {
        guard.clear();
    }
}

fn path_str(path: &Path) -> Result<String, RemoteFsError> {
    path.to_str()
        .map(str::to_string)
        .ok_or_else(|| RemoteFsError::Other {
            message: "remote path is not valid UTF-8".to_string(),
        })
}

pub(crate) fn is_safe_sftp_entry_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.chars().any(char::is_control)
}

fn join_remote(parent: &Path, name: &str) -> PathBuf {
    let parent_str = parent.to_string_lossy();
    if parent_str == "/" {
        PathBuf::from(format!("/{name}"))
    } else {
        PathBuf::from(format!("{}/{name}", parent_str.trim_end_matches('/')))
    }
}

fn to_file_stat(attrs: &FileAttributes) -> FileStat {
    FileStat {
        size: attrs.size,
        uid: attrs.uid,
        gid: attrs.gid,
        perm: attrs.permissions,
        atime: attrs.atime.map(u64::from),
        mtime: attrs.mtime.map(u64::from),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_and_separator_entry_names() {
        assert!(is_safe_sftp_entry_name("report.txt"));
        assert!(is_safe_sftp_entry_name(".env"));
        assert!(!is_safe_sftp_entry_name(""));
        assert!(!is_safe_sftp_entry_name("."));
        assert!(!is_safe_sftp_entry_name(".."));
        assert!(!is_safe_sftp_entry_name("../.bashrc"));
        assert!(!is_safe_sftp_entry_name("sub/file"));
        assert!(!is_safe_sftp_entry_name("sub\\file"));
        assert!(!is_safe_sftp_entry_name("bad\0name"));
    }
}
