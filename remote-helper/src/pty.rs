use std::collections::{HashMap, VecDeque};
use std::ffi::CString;
use std::fs;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::{Deserialize, Serialize};

const RING_BUFFER_CAPACITY: usize = 256 * 1024;
const DAEMON_IDLE_EXIT_SECS: u64 = 60;
const MAX_PTY_FRAME_BYTES: usize = 2 * 1024 * 1024;

static SIGWINCH_PENDING: AtomicBool = AtomicBool::new(false);
static NEXT_ATTACH_CLIENT_ID: AtomicU64 = AtomicU64::new(1);

extern "C" fn handle_sigwinch(_sig: libc::c_int) {
    SIGWINCH_PENDING.store(true, Ordering::SeqCst);
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum DaemonRequest {
    Attach {
        name: String,
        cols: u16,
        rows: u16,
        #[serde(default)]
        cwd: Option<String>,
    },
    Input {
        data_b64: String,
    },
    Resize {
        cols: u16,
        rows: u16,
    },
    Detach,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum DaemonResponse {
    Attached {
        name: String,
        reattached: bool,
        replay_b64: String,
    },
    Output {
        data_b64: String,
    },
    Exited {
        exit_code: i32,
    },
    Error {
        message: String,
    },
}

/// Bounded scrollback ring buffer retaining the most recent PTY output bytes
/// so a re-attaching client immediately sees recent screen context.
#[derive(Debug)]
pub struct ScrollbackRing {
    buf: VecDeque<u8>,
    capacity: usize,
}

impl ScrollbackRing {
    pub fn new(capacity: usize) -> Self {
        Self {
            buf: VecDeque::with_capacity(capacity.min(64 * 1024)),
            capacity: capacity.max(1),
        }
    }

    pub fn push(&mut self, data: &[u8]) {
        if data.len() >= self.capacity {
            self.buf.clear();
            let start = data.len() - self.capacity;
            self.buf.extend(&data[start..]);
            return;
        }
        let overflow = (self.buf.len() + data.len()).saturating_sub(self.capacity);
        if overflow > 0 {
            self.buf.drain(..overflow);
        }
        self.buf.extend(data);
    }

    pub fn snapshot(&self) -> Vec<u8> {
        let (a, b) = self.buf.as_slices();
        let mut out = Vec::with_capacity(self.buf.len());
        out.extend_from_slice(a);
        out.extend_from_slice(b);
        out
    }
}

fn default_socket_path() -> io::Result<PathBuf> {
    if let Ok(explicit) = std::env::var("SHELLSPAN_HELPER_PTY_SOCKET") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        // Binary lives at <server_dir>/helper/<version>-<hash>/shellspan-helper.
        if let Some(install_root) = exe.parent().and_then(|p| p.parent()) {
            let is_managed_helper_root = install_root
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| name == "helper")
                && install_root
                    .parent()
                    .and_then(|p| p.file_name())
                    .and_then(|n| n.to_str())
                    .is_some_and(|name| {
                        name == ".shellspan-server" || name == ".shellspan-dev-server"
                    });
            if is_managed_helper_root {
                return Ok(install_root.join("run/pty.sock"));
            }
        }
    }
    let home = std::env::var("HOME")
        .map_err(|_| io::Error::new(io::ErrorKind::NotFound, "HOME environment variable unset"))?;
    Ok(PathBuf::from(home).join(".shellspan-server/helper/run/pty.sock"))
}

pub fn validate_session_name(name: &str) -> Result<(), String> {
    if name.len() < 3
        || name.len() > 48
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!("invalid PTY session name: {name:?}"));
    }
    Ok(())
}

fn write_framed<W: Write, T: Serialize>(writer: &mut W, msg: &T) -> io::Result<()> {
    let payload =
        serde_json::to_vec(msg).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    if payload.len() > MAX_PTY_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "PTY frame exceeds limit",
        ));
    }
    writer.write_all(&(payload.len() as u32).to_be_bytes())?;
    writer.write_all(&payload)?;
    writer.flush()
}

fn read_framed<R: Read, T: for<'de> Deserialize<'de>>(reader: &mut R) -> io::Result<Option<T>> {
    let mut len_buf = [0_u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_PTY_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid PTY frame length: {len}"),
        ));
    }
    let mut buf = vec![0_u8; len];
    reader.read_exact(&mut buf)?;
    let parsed =
        serde_json::from_slice(&buf).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    Ok(Some(parsed))
}

struct ManagedPty {
    master_fd: RawFd,
    _master_owner: OwnedFd,
    child_pid: libc::pid_t,
    ring: Arc<Mutex<ScrollbackRing>>,
    attached_writer: Arc<Mutex<Option<(u64, UnixStream)>>>,
    exited: Arc<Mutex<Option<i32>>>,
}

impl ManagedPty {
    fn spawn(cols: u16, rows: u16, cwd: Option<&str>) -> io::Result<Arc<Self>> {
        let mut master: libc::c_int = -1;
        let mut slave: libc::c_int = -1;
        let ws = libc::winsize {
            ws_row: rows.max(1),
            ws_col: cols.max(1),
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let rc = unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &ws as *const libc::winsize as *mut libc::winsize,
            )
        };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }

        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/bin/sh".to_string());
        let shell_c = CString::new(shell.as_str())
            .unwrap_or_else(|_| CString::new("/bin/sh").expect("static string"));
        let arg0 = CString::new(format!(
            "-{}",
            Path::new(&shell)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("sh")
        ))
        .unwrap_or_else(|_| CString::new("-sh").expect("static string"));
        let cwd_c = cwd.and_then(|c| CString::new(c).ok());
        // Prepare the complete environment array BEFORE fork() so the child
        // performs zero heap allocations or env-lock acquisitions post-fork.
        let mut env_cstrings: Vec<CString> = Vec::new();
        let mut has_term = false;
        for (k, v) in std::env::vars_os() {
            if k == "TERM" {
                has_term = true;
            }
            if let (Some(ks), Some(vs)) = (k.to_str(), v.to_str()) {
                if let Ok(entry) = CString::new(format!("{ks}={vs}")) {
                    env_cstrings.push(entry);
                }
            }
        }
        if !has_term {
            if let Ok(term) = CString::new("TERM=xterm-256color") {
                env_cstrings.push(term);
            }
        }
        let mut env_ptrs: Vec<*const libc::c_char> =
            env_cstrings.iter().map(|s| s.as_ptr()).collect();
        env_ptrs.push(std::ptr::null());

        let pid = unsafe { libc::fork() };
        if pid < 0 {
            unsafe {
                libc::close(master);
                libc::close(slave);
            }
            return Err(io::Error::last_os_error());
        }
        if pid == 0 {
            unsafe {
                libc::close(master);
                libc::setsid();
                #[cfg(target_os = "linux")]
                {
                    let _ = libc::ioctl(slave, libc::TIOCSCTTY as _, 0);
                }
                #[cfg(target_os = "macos")]
                {
                    let _ = libc::ioctl(slave, libc::TIOCSCTTY as libc::c_ulong, 0);
                }
                libc::dup2(slave, 0);
                libc::dup2(slave, 1);
                libc::dup2(slave, 2);
                if slave > 2 {
                    libc::close(slave);
                }
                if let Some(ref dir) = cwd_c {
                    let _ = libc::chdir(dir.as_ptr());
                }
                let argv = [arg0.as_ptr(), std::ptr::null()];
                libc::execve(shell_c.as_ptr(), argv.as_ptr(), env_ptrs.as_ptr());
                libc::_exit(127);
            }
        }

        unsafe {
            libc::close(slave);
        }

        let master_owner = unsafe { OwnedFd::from_raw_fd(master) };
        let master_fd = master_owner.as_raw_fd();
        let ring = Arc::new(Mutex::new(ScrollbackRing::new(RING_BUFFER_CAPACITY)));
        let attached_writer: Arc<Mutex<Option<(u64, UnixStream)>>> = Arc::new(Mutex::new(None));
        let exited: Arc<Mutex<Option<i32>>> = Arc::new(Mutex::new(None));

        let managed = Arc::new(Self {
            master_fd,
            _master_owner: master_owner,
            child_pid: pid,
            ring: ring.clone(),
            attached_writer: attached_writer.clone(),
            exited: exited.clone(),
        });

        // Reader thread drains PTY output continuously even while detached.
        let reader_managed = managed.clone();
        std::thread::spawn(move || {
            let mut buf = [0_u8; 8192];
            loop {
                let n = unsafe {
                    libc::read(
                        reader_managed.master_fd,
                        buf.as_mut_ptr() as *mut libc::c_void,
                        buf.len(),
                    )
                };
                if n <= 0 {
                    break;
                }
                let slice = &buf[..(n as usize)];
                if let Ok(mut r) = reader_managed.ring.lock() {
                    r.push(slice);
                }
                let encoded = base64::engine::general_purpose::STANDARD.encode(slice);
                let frame = DaemonResponse::Output { data_b64: encoded };
                if let Ok(mut writer_slot) = reader_managed.attached_writer.lock() {
                    if let Some((_, stream)) = writer_slot.as_mut() {
                        if write_framed(stream, &frame).is_err() {
                            *writer_slot = None;
                        }
                    }
                }
            }
            let mut status: libc::c_int = 0;
            unsafe {
                libc::waitpid(reader_managed.child_pid, &mut status, 0);
            }
            let code = if libc::WIFEXITED(status) {
                libc::WEXITSTATUS(status)
            } else if libc::WIFSIGNALED(status) {
                128 + libc::WTERMSIG(status)
            } else {
                1
            };
            if let Ok(mut ex) = reader_managed.exited.lock() {
                *ex = Some(code);
            }
            if let Ok(mut writer_slot) = reader_managed.attached_writer.lock() {
                if let Some((_, stream)) = writer_slot.as_mut() {
                    let _ = write_framed(stream, &DaemonResponse::Exited { exit_code: code });
                }
                *writer_slot = None;
            }
        });

        Ok(managed)
    }

    fn write_input(&self, bytes: &[u8]) {
        let mut offset = 0;
        while offset < bytes.len() {
            let written = unsafe {
                libc::write(
                    self.master_fd,
                    bytes[offset..].as_ptr() as *const libc::c_void,
                    bytes.len() - offset,
                )
            };
            if written <= 0 {
                break;
            }
            offset += written as usize;
        }
    }

    fn resize(&self, cols: u16, rows: u16) {
        let ws = libc::winsize {
            ws_row: rows.max(1),
            ws_col: cols.max(1),
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        unsafe {
            let _ = libc::ioctl(self.master_fd, libc::TIOCSWINSZ as _, &ws);
        }
    }

    fn exit_code(&self) -> Option<i32> {
        self.exited.lock().ok().and_then(|g| *g)
    }
}

pub fn run_daemon(socket_override: Option<PathBuf>) -> io::Result<()> {
    // Detach from the spawning SSH session's process group and ignore SIGHUP/SIGPIPE
    // so disconnecting the terminal never kills managed background PTYs.
    unsafe {
        let _ = libc::setsid();
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    let socket_path = match socket_override {
        Some(p) => p,
        None => default_socket_path()?,
    };
    if let Some(parent) = socket_path.parent() {
        fs::create_dir_all(parent)?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    // Hold an exclusive non-blocking flock on a sibling lock file before
    // touching the socket so concurrent `pty-attach` spawns never race to
    // delete each other's freshly bound socket.
    let lock_path = socket_path.with_extension("lock");
    let lock_file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&lock_path)?;
    let _ = fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600));
    let flock_rc = unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if flock_rc != 0 {
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::WouldBlock {
            return Ok(());
        }
        return Err(err);
    }
    if socket_path.exists() {
        if UnixStream::connect(&socket_path).is_ok() {
            return Ok(());
        }
        let _ = fs::remove_file(&socket_path);
    }

    let listener = UnixListener::bind(&socket_path)?;
    let _ = fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600));
    listener.set_nonblocking(true)?;

    let sessions: Arc<Mutex<HashMap<String, Arc<ManagedPty>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let mut idle_since: Option<Instant> = None;

    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                idle_since = None;
                let sessions_ref = sessions.clone();
                std::thread::spawn(move || {
                    handle_daemon_client(stream, sessions_ref);
                });
            }
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                // Prune exited sessions and check idle shutdown.
                let active_count = if let Ok(mut map) = sessions.lock() {
                    map.retain(|_, pty| pty.exit_code().is_none());
                    map.len()
                } else {
                    0
                };
                if active_count == 0 {
                    let started = idle_since.get_or_insert_with(Instant::now);
                    if started.elapsed() >= Duration::from_secs(DAEMON_IDLE_EXIT_SECS) {
                        break;
                    }
                } else {
                    idle_since = None;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) => break,
        }
    }

    let _ = fs::remove_file(&socket_path);
    drop(lock_file);
    Ok(())
}

fn handle_daemon_client(
    mut stream: UnixStream,
    sessions: Arc<Mutex<HashMap<String, Arc<ManagedPty>>>>,
) {
    let _ = stream.set_nonblocking(false);
    let first = match read_framed::<_, DaemonRequest>(&mut stream) {
        Ok(Some(req)) => req,
        _ => return,
    };
    let (name, cols, rows, cwd) = match first {
        DaemonRequest::Attach {
            name,
            cols,
            rows,
            cwd,
        } => (name, cols, rows, cwd),
        _ => {
            let _ = write_framed(
                &mut stream,
                &DaemonResponse::Error {
                    message: "expected Attach frame first".to_string(),
                },
            );
            return;
        }
    };
    if let Err(err) = validate_session_name(&name) {
        let _ = write_framed(&mut stream, &DaemonResponse::Error { message: err });
        return;
    }

    let (pty, reattached) = {
        let mut map = match sessions.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if let Some(existing) = map.get(&name).cloned() {
            if existing.exit_code().is_none() {
                (existing, true)
            } else {
                map.remove(&name);
                match ManagedPty::spawn(cols, rows, cwd.as_deref()) {
                    Ok(created) => {
                        map.insert(name.clone(), created.clone());
                        (created, false)
                    }
                    Err(err) => {
                        let _ = write_framed(
                            &mut stream,
                            &DaemonResponse::Error {
                                message: format!("failed to spawn PTY: {err}"),
                            },
                        );
                        return;
                    }
                }
            }
        } else {
            match ManagedPty::spawn(cols, rows, cwd.as_deref()) {
                Ok(created) => {
                    map.insert(name.clone(), created.clone());
                    (created, false)
                }
                Err(err) => {
                    let _ = write_framed(
                        &mut stream,
                        &DaemonResponse::Error {
                            message: format!("failed to spawn PTY: {err}"),
                        },
                    );
                    return;
                }
            }
        }
    };

    let my_client_id = NEXT_ATTACH_CLIENT_ID.fetch_add(1, Ordering::Relaxed);
    let writer_clone = match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };
    let replay_bytes = pty.ring.lock().map(|r| r.snapshot()).unwrap_or_default();
    let replay_b64 = base64::engine::general_purpose::STANDARD.encode(&replay_bytes);
    if let Ok(mut slot) = pty.attached_writer.lock() {
        let mut writer = writer_clone;
        if write_framed(
            &mut writer,
            &DaemonResponse::Attached {
                name: name.clone(),
                reattached,
                replay_b64,
            },
        )
        .is_err()
        {
            return;
        }
        *slot = Some((my_client_id, writer));
    }
    pty.resize(cols, rows);

    while let Ok(Some(req)) = read_framed::<_, DaemonRequest>(&mut stream) {
        match req {
            DaemonRequest::Input { data_b64 } => {
                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&data_b64) {
                    pty.write_input(&bytes);
                }
            }
            DaemonRequest::Resize { cols, rows } => {
                pty.resize(cols, rows);
            }
            DaemonRequest::Detach => break,
            DaemonRequest::Attach { .. } => {}
        }
    }

    if let Ok(mut slot) = pty.attached_writer.lock() {
        if slot.as_ref().is_some_and(|(id, _)| *id == my_client_id) {
            *slot = None;
        }
    };
}

fn ensure_daemon_connected(socket_path: &Path) -> io::Result<UnixStream> {
    if let Ok(stream) = UnixStream::connect(socket_path) {
        return Ok(stream);
    }
    let exe = std::env::current_exe()?;
    let mut cmd = Command::new(exe);
    cmd.arg("pty-daemon")
        .arg("--socket")
        .arg(socket_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = cmd.spawn()?;
    // Reap the spawned daemon child asynchronously so it never becomes a
    // `<defunct>` zombie if another daemon already holds the flock and exits immediately.
    std::thread::spawn(move || {
        let _ = child.wait();
    });

    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if let Ok(stream) = UnixStream::connect(socket_path) {
            return Ok(stream);
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        "timed out waiting for shellspan-helper pty-daemon",
    ))
}

fn current_terminal_size() -> (u16, u16) {
    let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::ioctl(libc::STDIN_FILENO, libc::TIOCGWINSZ as _, &mut ws) };
    if rc == 0 && ws.ws_col > 0 && ws.ws_row > 0 {
        (ws.ws_col, ws.ws_row)
    } else {
        (80, 24)
    }
}

struct RawTerminalGuard {
    original: Option<libc::termios>,
}

impl RawTerminalGuard {
    fn enter() -> Self {
        let is_tty = unsafe { libc::isatty(libc::STDIN_FILENO) == 1 };
        if !is_tty {
            return Self { original: None };
        }
        let mut orig: libc::termios = unsafe { std::mem::zeroed() };
        if unsafe { libc::tcgetattr(libc::STDIN_FILENO, &mut orig) } != 0 {
            return Self { original: None };
        }
        let mut raw = orig;
        unsafe {
            libc::cfmakeraw(&mut raw);
            let _ = libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw);
        }
        Self {
            original: Some(orig),
        }
    }
}

impl Drop for RawTerminalGuard {
    fn drop(&mut self) {
        if let Some(orig) = self.original {
            unsafe {
                let _ = libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &orig);
            }
        }
    }
}

pub fn run_attach(
    name: String,
    cwd: Option<String>,
    socket_override: Option<PathBuf>,
) -> io::Result<i32> {
    validate_session_name(&name).map_err(|msg| io::Error::new(io::ErrorKind::InvalidInput, msg))?;
    let socket_path = match socket_override {
        Some(p) => p,
        None => default_socket_path()?,
    };
    let mut stream = ensure_daemon_connected(&socket_path)?;
    let (cols, rows) = current_terminal_size();
    write_framed(
        &mut stream,
        &DaemonRequest::Attach {
            name,
            cols,
            rows,
            cwd,
        },
    )?;

    let first = read_framed::<_, DaemonResponse>(&mut stream)?.ok_or_else(|| {
        io::Error::new(io::ErrorKind::UnexpectedEof, "daemon closed unexpectedly")
    })?;
    let _raw_guard = RawTerminalGuard::enter();
    unsafe {
        libc::signal(
            libc::SIGWINCH,
            handle_sigwinch as *const () as libc::sighandler_t,
        );
    }

    let mut stdout = io::stdout();
    match first {
        DaemonResponse::Attached { replay_b64, .. } => {
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&replay_b64) {
                if !bytes.is_empty() {
                    let _ = stdout.write_all(&bytes);
                    let _ = stdout.flush();
                }
            }
        }
        DaemonResponse::Error { message } => {
            return Err(io::Error::other(message));
        }
        DaemonResponse::Exited { exit_code } => return Ok(exit_code),
        DaemonResponse::Output { data_b64 } => {
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&data_b64) {
                let _ = stdout.write_all(&bytes);
                let _ = stdout.flush();
            }
        }
    }

    let writer_stream = Arc::new(Mutex::new(stream.try_clone()?));
    let done = Arc::new(AtomicBool::new(false));

    // Forward stdin bytes to daemon.
    let writer_for_stdin = writer_stream.clone();
    let done_for_stdin = done.clone();
    std::thread::spawn(move || {
        let mut stdin = io::stdin();
        let mut buf = [0_u8; 4096];
        while !done_for_stdin.load(Ordering::Relaxed) {
            match stdin.read(&mut buf) {
                Ok(0) | Err(_) => {
                    if let Ok(mut s) = writer_for_stdin.lock() {
                        let _ = write_framed(&mut *s, &DaemonRequest::Detach);
                        let _ = s.shutdown(std::net::Shutdown::Both);
                    }
                    break;
                }
                Ok(n) => {
                    let data_b64 = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    if let Ok(mut s) = writer_for_stdin.lock() {
                        if write_framed(&mut *s, &DaemonRequest::Input { data_b64 }).is_err() {
                            break;
                        }
                    }
                }
            }
        }
    });

    // Forward SIGWINCH resize notifications.
    let writer_for_winch = writer_stream.clone();
    let done_for_winch = done.clone();
    std::thread::spawn(move || {
        while !done_for_winch.load(Ordering::Relaxed) {
            if SIGWINCH_PENDING.swap(false, Ordering::SeqCst) {
                let (c, r) = current_terminal_size();
                if let Ok(mut s) = writer_for_winch.lock() {
                    let _ = write_framed(&mut *s, &DaemonRequest::Resize { cols: c, rows: r });
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    });

    let mut exit_code = 0;
    while let Ok(Some(resp)) = read_framed::<_, DaemonResponse>(&mut stream) {
        match resp {
            DaemonResponse::Output { data_b64 } => {
                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&data_b64) {
                    if stdout.write_all(&bytes).is_err() || stdout.flush().is_err() {
                        break;
                    }
                }
            }
            DaemonResponse::Exited { exit_code: code } => {
                exit_code = code;
                break;
            }
            DaemonResponse::Error { message } => {
                done.store(true, Ordering::SeqCst);
                return Err(io::Error::other(message));
            }
            DaemonResponse::Attached { .. } => {}
        }
    }

    done.store(true, Ordering::SeqCst);
    Ok(exit_code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrollback_ring_retains_most_recent_bytes_within_capacity() {
        let mut ring = ScrollbackRing::new(8);
        ring.push(b"12345");
        assert_eq!(ring.snapshot(), b"12345");
        ring.push(b"67890");
        assert_eq!(ring.snapshot(), b"34567890");
        ring.push(b"abcdefghijkl");
        assert_eq!(ring.snapshot(), b"efghijkl");
    }

    #[test]
    fn validates_pty_session_names_strictly() {
        assert!(validate_session_name("ss-0123456789abcdef").is_ok());
        assert!(validate_session_name("ab").is_err());
        assert!(validate_session_name("ss;rm -rf /").is_err());
        assert!(validate_session_name("../evil").is_err());
    }
}
