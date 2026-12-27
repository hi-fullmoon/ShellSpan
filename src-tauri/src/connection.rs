use crate::known_hosts::check_host_key_against_file;
use crate::models::{
    AuthMethod, ConnectedSftp, ConnectionError, ConnectionPreflightResult,
    ConnectionPreflightStatus, ConnectionPreflightStep, ConnectionPreflightStepId,
    ConnectionPreflightStepStatus, HostKeyCheckResult, HostKeyCheckStatus, JumpHostConfig,
    RemoteConnectionRequest, RemoteFsError, SessionCreateRequest,
};
use crate::sftp_pool::{connection_key, ConnectClaim, SftpPool, SFTP_POOL_GET_ABORTED_MESSAGE};
use log::{debug, error, warn};
use socket2::{SockRef, TcpKeepalive};
use ssh2::Session;
pub(crate) mod interactive_auth;
pub(crate) mod terminal_deadline;
use std::{
    io::{Read, Write},
    net::{IpAddr, Ipv6Addr, SocketAddr, TcpListener, TcpStream, ToSocketAddrs},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering as AtomicOrdering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};

const SSH_TCP_KEEPALIVE_TIME_SECS: u64 = 20;
const SSH_TCP_KEEPALIVE_INTERVAL_SECS: u64 = 10;
const SSH_SESSION_IO_TIMEOUT_MS: u32 = 15_000;
const SSH_TRANSFER_IO_TIMEOUT_MS: u32 = 120_000;
const JUMP_BRIDGE_RETRY_INTERVAL: Duration = Duration::from_millis(10);
const JUMP_BRIDGE_IDLE_POLL_TIMEOUT_MS: i32 = 1_000;
const JUMP_BRIDGE_CANCEL_POLL_TIMEOUT_MS: i32 = 100;
const JUMP_BRIDGE_WINDOW_POLL_TIMEOUT_MS: i32 = 20;
/// Per-address TCP connect budget when no scoped connection deadline applies.
/// Every resolved address is attempted sequentially, so dual-stack hosts can
/// spend up to twice this before connect fails.
pub(crate) const TCP_CONNECT_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(12);
pub(crate) const SSH_SESSION_KEEPALIVE_INTERVAL_SECS: u32 = 20;

pub(crate) struct TransferTimeoutGuard<'a> {
    session: &'a Session,
    previous_timeout_ms: u32,
}

impl<'a> TransferTimeoutGuard<'a> {
    pub(crate) fn new(session: &'a Session) -> Self {
        Self::with_timeout(session, SSH_TRANSFER_IO_TIMEOUT_MS)
    }

    fn with_timeout(session: &'a Session, timeout_ms: u32) -> Self {
        let previous_timeout_ms = session.timeout();
        session.set_timeout(timeout_ms);
        Self {
            session,
            previous_timeout_ms,
        }
    }
}

impl Drop for TransferTimeoutGuard<'_> {
    fn drop(&mut self) {
        self.session.set_timeout(self.previous_timeout_ms);
    }
}

pub(crate) fn connect_sftp(
    request: &RemoteConnectionRequest,
    pool: Option<&SftpPool>,
    known_hosts_path: Option<&Path>,
) -> Result<Arc<Mutex<ConnectedSftp>>, RemoteFsError> {
    connect_sftp_with_abort(request, pool, known_hosts_path, None)
}

pub(crate) fn connect_sftp_with_abort(
    request: &RemoteConnectionRequest,
    pool: Option<&SftpPool>,
    known_hosts_path: Option<&Path>,
    abort_flag: Option<&AtomicBool>,
) -> Result<Arc<Mutex<ConnectedSftp>>, RemoteFsError> {
    connect_sftp_inner(request, pool, known_hosts_path, abort_flag)
        .map_err(RemoteFsError::from_connection_error)
}

fn connect_sftp_inner(
    request: &RemoteConnectionRequest,
    pool: Option<&SftpPool>,
    known_hosts_path: Option<&Path>,
    abort_flag: Option<&AtomicBool>,
) -> Result<Arc<Mutex<ConnectedSftp>>, ConnectionError> {
    validate_connection_fields(&request.host, &request.username)
        .map_err(|message| ConnectionError::Other { message })?;
    if let Some(ref jump) = request.jump_host {
        // The jump host is a network endpoint too: apply the same field and
        // blocked-host validation as the target host.
        validate_connection_fields(&jump.host, &jump.username)
            .map_err(|message| ConnectionError::Other { message })?;
    }
    debug!(
        "Connecting SFTP {}",
        summarize_remote_connection_request(request)
    );

    if let Some(pool) = pool {
        let lookup_cached = || match abort_flag {
            Some(_) => pool.get_with_abort(request, abort_flag),
            None => Ok(pool.get(request)),
        };
        if let Some(cached) = lookup_cached()? {
            return Ok(cached);
        };
        ensure_sftp_connect_not_aborted(abort_flag)?;
        // Deduplicate concurrent handshakes: one caller leads, the rest wait.
        let key = connection_key(request);
        return match pool.begin_connect(&key) {
            // The guard must stay bound across the handshake: if
            // create_sftp_connection panics, dropping it fails the slot so
            // followers do not wait forever.
            ConnectClaim::Leader(guard) => {
                // Close the get-miss/begin-connect race: another leader can
                // finish after our first lookup but before this claim. Recheck
                // while our slot prevents any new leader from starting, then
                // publish that cached connection to followers instead of
                // performing a redundant handshake. Once leadership is
                // claimed, complete a genuinely needed handshake even if this
                // caller becomes stale: a current follower may already depend
                // on the same reusable result and must not inherit the stale
                // caller's cancellation.
                let result = reuse_raced_pool_entry_or_connect(pool.get(request), || {
                    create_sftp_connection(request, known_hosts_path)
                });
                pool.finish_connect(&guard, result)
            }
            ConnectClaim::Follower(slot) => pool.wait_connect(&key, slot, abort_flag),
        };
    }

    ensure_sftp_connect_not_aborted(abort_flag)?;
    create_sftp_connection_with_abort(request, known_hosts_path, abort_flag)
}

fn reuse_raced_pool_entry_or_connect<T, E>(
    cached: Option<T>,
    connect: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    match cached {
        Some(cached) => Ok(cached),
        None => connect(),
    }
}

fn ensure_sftp_connect_not_aborted(abort_flag: Option<&AtomicBool>) -> Result<(), ConnectionError> {
    if abort_flag.is_some_and(|flag| flag.load(AtomicOrdering::SeqCst)) {
        return Err(ConnectionError::Other {
            message: SFTP_POOL_GET_ABORTED_MESSAGE.to_string(),
        });
    }
    Ok(())
}

pub(crate) fn connect_ssh_session_with_abort(
    request: &RemoteConnectionRequest,
    known_hosts_path: Option<&Path>,
    abort_flag: Option<&AtomicBool>,
) -> Result<(Session, Option<Session>), RemoteFsError> {
    validate_connection_fields(&request.host, &request.username)
        .map_err(|message| RemoteFsError::Other { message })?;
    if let Some(ref jump) = request.jump_host {
        validate_connection_fields(&jump.host, &jump.username)
            .map_err(|message| RemoteFsError::Other { message })?;
    }
    create_ssh_session_with_abort(request, known_hosts_path, abort_flag)
        .map_err(RemoteFsError::from_connection_error)
}

fn create_ssh_session_with_abort(
    request: &RemoteConnectionRequest,
    known_hosts_path: Option<&Path>,
    abort_flag: Option<&AtomicBool>,
) -> Result<(Session, Option<Session>), ConnectionError> {
    ensure_sftp_connect_not_aborted(abort_flag)?;
    if let Some(ref jump) = request.jump_host {
        let (jump_session, target_session) = connect_through_jump_host_with_identity_files(
            jump,
            &request.host,
            request.port,
            &request.username,
            request.auth_method,
            request.password.as_deref(),
            request.private_key_data.as_deref(),
            request.passphrase.as_deref(),
            request.identity_files.as_deref(),
            known_hosts_path,
        )?;
        ensure_sftp_connect_not_aborted(abort_flag)?;
        Ok((target_session, Some(jump_session)))
    } else {
        let tcp = connect_tcp_stream(&request.host, request.port)
            .map_err(|message| ConnectionError::Other { message })?;
        ensure_sftp_connect_not_aborted(abort_flag)?;
        let session = open_authenticated_session_with_identity_files(
            tcp,
            &request.username,
            request.auth_method,
            request.password.as_deref(),
            request.private_key_data.as_deref(),
            request.passphrase.as_deref(),
            request.identity_files.as_deref(),
            &request.host,
            request.port,
            known_hosts_path,
        )?;
        ensure_sftp_connect_not_aborted(abort_flag)?;
        Ok((session, None))
    }
}

fn create_sftp_connection(
    request: &RemoteConnectionRequest,
    known_hosts_path: Option<&Path>,
) -> Result<Arc<Mutex<ConnectedSftp>>, ConnectionError> {
    create_sftp_connection_with_abort(request, known_hosts_path, None)
}

fn create_sftp_connection_with_abort(
    request: &RemoteConnectionRequest,
    known_hosts_path: Option<&Path>,
    abort_flag: Option<&AtomicBool>,
) -> Result<Arc<Mutex<ConnectedSftp>>, ConnectionError> {
    let (session, jump_session) =
        create_ssh_session_with_abort(request, known_hosts_path, abort_flag)?;
    ensure_sftp_connect_not_aborted(abort_flag)?;

    let sftp = session.sftp().map_err(|error| ConnectionError::Other {
        message: format!("failed to open sftp subsystem: {error}"),
    })?;

    let connected = Arc::new(Mutex::new(ConnectedSftp {
        session,
        sftp,
        _jump_session: jump_session,
    }));

    debug!(
        "Connected SFTP host={} port={} username={}",
        request.host, request.port, request.username
    );

    Ok(connected)
}

pub(crate) fn validate_connection_fields(host: &str, username: &str) -> Result<(), String> {
    let host = host.trim();
    if host.is_empty() {
        return Err("host is required".to_string());
    }
    if username.trim().is_empty() {
        return Err("username is required".to_string());
    }
    if is_blocked_host(host) {
        return Err(format!("connections to {host} are blocked"));
    }
    Ok(())
}

pub(crate) fn validate_host(host: &str) -> Result<(), String> {
    let host = host.trim();
    if host.is_empty() {
        return Err("host is required".to_string());
    }
    if is_blocked_host(host) {
        return Err(format!("connections to {host} are blocked"));
    }
    Ok(())
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NetworkDestinationDenyList {
    hosts: Vec<String>,
    addresses: Vec<IpAddr>,
}

pub(crate) fn network_destination_deny_list() -> &'static NetworkDestinationDenyList {
    static POLICY: std::sync::LazyLock<NetworkDestinationDenyList> =
        std::sync::LazyLock::new(|| {
            serde_json::from_str(include_str!(
                "../../protocol/agent/runtime/blocked-network-destinations.json"
            ))
            .expect("valid bundled network destination deny list")
        });
    &POLICY
}

fn is_blocked_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    let candidate = lower
        .trim_start_matches("http://")
        .trim_start_matches("https://");
    let candidate = candidate.split('/').next().unwrap_or(candidate);
    let candidate = strip_port(candidate);
    if network_destination_deny_list()
        .hosts
        .iter()
        .any(|blocked| blocked == candidate.trim_end_matches('.'))
    {
        return true;
    }
    match candidate.parse::<IpAddr>() {
        Ok(ip) => is_blocked_ip(normalize_ip(ip)),
        Err(_) => false,
    }
}

/// Collapse IPv4-mapped IPv6 addresses (e.g. ::ffff:169.254.169.254) so the
/// range checks cannot be bypassed with a mapped spelling.
fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        v4 => v4,
    }
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    if network_destination_deny_list().addresses.contains(&ip) {
        return true;
    }
    // Link-local covers the cloud metadata endpoints (169.254.0.0/16,
    // fe80::/10). Loopback is intentionally allowed: this is a user-driven
    // desktop SSH/SFTP client, and connecting to 127.0.0.1 / ::1 is a
    // legitimate use case (local VMs, tunnels, dev servers).
    match ip {
        IpAddr::V4(v4) => v4.is_link_local() || v4.is_unspecified(),
        IpAddr::V6(v6) => v6.is_unspecified() || is_ipv6_link_local(&v6),
    }
}

/// fe80::/10 — `Ipv6Addr::is_unicast_link_local` is not stable yet.
fn is_ipv6_link_local(addr: &Ipv6Addr) -> bool {
    (addr.segments()[0] & 0xffc0) == 0xfe80
}

fn strip_port(host: &str) -> &str {
    if host.starts_with('[') {
        if let Some(end) = host.find(']') {
            return &host[1..end];
        }
        return host;
    }
    if host.matches(':').count() == 1 {
        if let Some(idx) = host.find(':') {
            return &host[..idx];
        }
    }
    host
}

fn has_secret_value(value: Option<&str>) -> bool {
    value.is_some_and(|item| !item.trim().is_empty())
}

fn summarize_connection_fields(
    host: &str,
    port: u16,
    username: &str,
    auth_method: AuthMethod,
    password: Option<&str>,
    private_key_data: Option<&str>,
    passphrase: Option<&str>,
) -> String {
    format!(
        "host={} port={} username={} auth_method={} has_password={} has_private_key_data={} has_passphrase={}",
        host.trim(),
        port,
        username.trim(),
        auth_method.as_str(),
        has_secret_value(password),
        has_secret_value(private_key_data),
        has_secret_value(passphrase),
    )
}

pub(crate) fn summarize_session_request(request: &SessionCreateRequest) -> String {
    let connection = summarize_connection_fields(
        &request.host,
        request.port,
        &request.username,
        request.auth_method,
        request.password.as_deref(),
        request.private_key_data.as_deref(),
        request.passphrase.as_deref(),
    );
    let operation_id = request
        .operation_id
        .as_deref()
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 128
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
        })
        .unwrap_or("untracked");
    format!("operation_id={operation_id} {connection}")
}

pub(crate) fn summarize_remote_connection_request(request: &RemoteConnectionRequest) -> String {
    summarize_connection_fields(
        &request.host,
        request.port,
        &request.username,
        request.auth_method,
        request.password.as_deref(),
        request.private_key_data.as_deref(),
        request.passphrase.as_deref(),
    )
}

pub(crate) fn connect_tcp_stream(host: &str, port: u16) -> Result<TcpStream, String> {
    let socket_addrs = resolve_socket_addresses(host, port)?;
    let address = format!("{}:{port}", format_host_for_socket_address(host));
    debug!("Opening TCP connection address={address}");

    // Try every resolved address (e.g. IPv6 then IPv4) instead of giving up
    // on the first one.
    let mut last_error = None;
    for socket_addr in socket_addrs {
        if let Some(result) = terminal_deadline::connect(&socket_addr) {
            match result {
                Ok(tcp) => {
                    configure_tcp_stream(&tcp).map_err(|error| error.to_string())?;
                    return Ok(tcp);
                }
                Err(error) => {
                    last_error = Some(std::io::Error::other(error));
                    continue;
                }
            }
        }
        let timeout = SCOPED_CONNECTION_IO.with(|slot| {
            slot.borrow()
                .as_ref()
                .map_or(TCP_CONNECT_ATTEMPT_TIMEOUT, |context| {
                    context
                        .deadline
                        .saturating_duration_since(std::time::Instant::now())
                        .min(Duration::from_millis(500))
                })
        });
        if timeout.is_zero() {
            return Err("scoped connection deadline exceeded".into());
        }
        match TcpStream::connect_timeout(&socket_addr, timeout) {
            Ok(tcp) => {
                configure_tcp_stream(&tcp).map_err(|error| {
                    format!("failed to configure TCP socket for {address}: {error}")
                })?;
                return Ok(tcp);
            }
            Err(error) => {
                debug!("TCP connect to {socket_addr} failed: {error}");
                last_error = Some(error);
            }
        }
    }

    Err(format!(
        "failed to connect to {address}: {}",
        last_error.expect("at least one address was attempted")
    ))
}

pub(crate) fn resolve_socket_addresses(host: &str, port: u16) -> Result<Vec<SocketAddr>, String> {
    validate_host(host)?;
    let address = format!("{}:{port}", format_host_for_socket_address(host));
    let scoped = SCOPED_CONNECTION_IO.with(|slot| slot.borrow().clone());
    let socket_addrs: Vec<_> = if let Some(context) = scoped {
        tokio::runtime::Handle::try_current().map_err(|_| "scoped resolver requires runtime")?.block_on(async {
            tokio::select! {
                biased;
                _ = context.cancellation.cancelled() => Err("scoped DNS cancelled".to_string()),
                result = tokio::time::timeout_at(tokio::time::Instant::from_std(context.deadline), tokio::net::lookup_host(address.as_str())) => result.map_err(|_| "scoped DNS deadline".to_string())?.map(|addresses| addresses.take(32).collect()).map_err(|e| e.to_string()),
            }
        })?
    } else if let Some(result) = terminal_deadline::resolve(&address) {
        result?
    } else {
        address
            .as_str()
            .to_socket_addrs()
            .map_err(|error| format!("failed to resolve {address}: {error}"))?
            .collect()
    };
    if socket_addrs.is_empty() {
        return Err(format!("no socket address found for {address}"));
    }

    for socket_addr in &socket_addrs {
        if is_blocked_ip(normalize_ip(socket_addr.ip())) {
            return Err(format!("connections to {} are blocked", socket_addr.ip()));
        }
    }
    Ok(socket_addrs)
}

fn format_host_for_socket_address(host: &str) -> String {
    if host.parse::<Ipv6Addr>().is_ok() {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

fn configure_tcp_stream(tcp: &TcpStream) -> std::io::Result<()> {
    tcp.set_nodelay(true)?;

    let keepalive = TcpKeepalive::new()
        .with_time(Duration::from_secs(SSH_TCP_KEEPALIVE_TIME_SECS))
        .with_interval(Duration::from_secs(SSH_TCP_KEEPALIVE_INTERVAL_SECS));

    SockRef::from(tcp).set_tcp_keepalive(&keepalive)?;
    Ok(())
}

#[cfg_attr(not(test), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
pub(crate) fn open_authenticated_session(
    tcp: TcpStream,
    username: &str,
    auth_method: AuthMethod,
    password: Option<&str>,
    private_key_data: Option<&str>,
    passphrase: Option<&str>,
    host: &str,
    port: u16,
    known_hosts_path: Option<&Path>,
) -> Result<Session, ConnectionError> {
    open_authenticated_session_with_identity_files(
        tcp,
        username,
        auth_method,
        password,
        private_key_data,
        passphrase,
        None,
        host,
        port,
        known_hosts_path,
    )
}

#[allow(clippy::too_many_arguments)]
fn open_authenticated_session_shared(
    tcp: Arc<TcpStream>,
    username: &str,
    auth_method: AuthMethod,
    password: Option<&str>,
    private_key_data: Option<&str>,
    passphrase: Option<&str>,
    identity_files: Option<&[String]>,
    host: &str,
    port: u16,
    known_hosts_path: Option<&Path>,
) -> Result<Session, ConnectionError> {
    debug!(
        "Opening authenticated SSH session username={} auth_method={}",
        username,
        auth_method.as_str()
    );
    let mut session = open_handshaken_session_shared(tcp, host, port)?;

    if let Some(path) = known_hosts_path {
        verify_session_host_key(&session, host, port, path)?;
    }

    authenticate(
        &mut session,
        host,
        port,
        username,
        auth_method,
        password,
        private_key_data,
        passphrase,
        identity_files,
    )?;

    debug!(
        "SSH authentication succeeded username={} auth_method={}",
        username,
        auth_method.as_str()
    );
    session.set_keepalive(true, SSH_SESSION_KEEPALIVE_INTERVAL_SECS);
    Ok(session)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn open_authenticated_session_with_identity_files(
    tcp: TcpStream,
    username: &str,
    auth_method: AuthMethod,
    password: Option<&str>,
    private_key_data: Option<&str>,
    passphrase: Option<&str>,
    identity_files: Option<&[String]>,
    host: &str,
    port: u16,
    known_hosts_path: Option<&Path>,
) -> Result<Session, ConnectionError> {
    open_authenticated_session_shared(
        Arc::new(tcp),
        username,
        auth_method,
        password,
        private_key_data,
        passphrase,
        identity_files,
        host,
        port,
        known_hosts_path,
    )
}

pub(crate) fn open_handshaken_session(
    tcp: TcpStream,
    host: &str,
    port: u16,
) -> Result<Session, ConnectionError> {
    open_handshaken_session_shared(Arc::new(tcp), host, port)
}

fn open_handshaken_session_shared(
    tcp: Arc<TcpStream>,
    host: &str,
    port: u16,
) -> Result<Session, ConnectionError> {
    register_scoped_socket(&tcp).map_err(|message| ConnectionError::Other { message })?;
    let mut session = Session::new().map_err(|error| ConnectionError::Other {
        message: format!("session init failed: {error}"),
    })?;
    session.set_tcp_stream(SharedTcpStream(tcp));
    session.set_timeout(SSH_SESSION_IO_TIMEOUT_MS);
    terminal_deadline::handshake(&mut session).map_err(|error| {
        error!("SSH handshake failed remote={host}:{port}: {error}");
        ConnectionError::Other {
            message: format!("ssh handshake failed: {error}"),
        }
    })?;

    Ok(session)
}

fn verify_session_host_key(
    session: &Session,
    host: &str,
    port: u16,
    known_hosts_path: &Path,
) -> Result<HostKeyCheckResult, ConnectionError> {
    match check_host_key_against_file(session, host, port, known_hosts_path) {
        Ok(result) => Ok(result),
        Err(result) => match result.status {
            HostKeyCheckStatus::NotFound => Err(ConnectionError::HostKeyUnknown {
                host: host.to_string(),
                port,
                fingerprint: result.fingerprint,
            }),
            HostKeyCheckStatus::Mismatch => Err(ConnectionError::HostKeyMismatch {
                host: host.to_string(),
                port,
                fingerprint: result.fingerprint,
            }),
            _ => Err(ConnectionError::Other {
                message: result
                    .message
                    .unwrap_or_else(|| "host key check failed".to_string()),
            }),
        },
    }
}

pub(crate) fn open_session_for_host_key(host: &str, port: u16) -> Result<Session, String> {
    debug!("Opening SSH session for host key check host={host} port={port}");
    let tcp = connect_tcp_stream(host, port)?;
    let mut session = Session::new().map_err(|error| format!("session init failed: {error}"))?;
    session.set_tcp_stream(tcp);
    session.set_timeout(SSH_SESSION_IO_TIMEOUT_MS);
    terminal_deadline::handshake(&mut session)
        .map_err(|error| format!("ssh handshake failed: {error}"))?;
    Ok(session)
}

#[cfg(test)]
pub(crate) fn trusted_known_hosts_fixture(
    host: &str,
    port: u16,
) -> (tempfile::TempDir, std::path::PathBuf) {
    use ssh2::{KnownHostFileKind, KnownHostKeyFormat};

    let temp = tempfile::tempdir().expect("create isolated known-hosts directory");
    let path = temp.path().join("known_hosts");
    let handshake = open_session_for_host_key(host, port).expect("read isolated host key");
    let (key, key_type) = handshake.host_key().expect("server exposes a host key");
    let key_format = match key_type {
        ssh2::HostKeyType::Rsa => KnownHostKeyFormat::SshRsa,
        ssh2::HostKeyType::Dss => KnownHostKeyFormat::SshDss,
        ssh2::HostKeyType::Ecdsa256 => KnownHostKeyFormat::Ecdsa256,
        ssh2::HostKeyType::Ecdsa384 => KnownHostKeyFormat::Ecdsa384,
        ssh2::HostKeyType::Ecdsa521 => KnownHostKeyFormat::Ecdsa521,
        ssh2::HostKeyType::Ed25519 => KnownHostKeyFormat::Ed25519,
        ssh2::HostKeyType::Unknown => KnownHostKeyFormat::Unknown,
    };
    let host_with_port = if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    };
    let mut known_hosts = handshake.known_hosts().expect("initialize known hosts");
    known_hosts
        .add(&host_with_port, key, &host_with_port, key_format)
        .expect("trust isolated host key");
    known_hosts
        .write_file(&path, KnownHostFileKind::OpenSSH)
        .expect("persist isolated host key");
    (temp, path)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn connect_through_jump_host_with_identity_files(
    jump: &JumpHostConfig,
    target_host: &str,
    target_port: u16,
    target_username: &str,
    target_auth_method: AuthMethod,
    target_password: Option<&str>,
    target_private_key_data: Option<&str>,
    target_passphrase: Option<&str>,
    target_identity_files: Option<&[String]>,
    known_hosts_path: Option<&Path>,
) -> Result<(Session, Session), ConnectionError> {
    debug!(
        "Connecting through jump host {}:{} to target {}:{}",
        jump.host, jump.port, target_host, target_port
    );

    let (jump_session, client_stream) =
        connect_jump_tcp_stream(jump, target_host, target_port, known_hosts_path)?;

    // Open authenticated session on the client side of the bridge.
    let target_session = open_authenticated_session_with_identity_files(
        client_stream,
        target_username,
        target_auth_method,
        target_password,
        target_private_key_data,
        target_passphrase,
        target_identity_files,
        target_host,
        target_port,
        known_hosts_path,
    )?;

    debug!("Connected to target through jump host successfully");
    Ok((jump_session, target_session))
}

/// Authorize the jump host and open a TCP stream without authenticating to the
/// destination. Callers must verify the destination key independently.
pub(crate) fn connect_jump_tcp_stream(
    jump: &JumpHostConfig,
    target_host: &str,
    target_port: u16,
    known_hosts_path: Option<&Path>,
) -> Result<(Session, TcpStream), ConnectionError> {
    let jump_tcp = Arc::new(
        connect_tcp_stream(&jump.host, jump.port)
            .map_err(|message| ConnectionError::Other { message })?,
    );
    let jump_session = open_authenticated_session_shared(
        Arc::clone(&jump_tcp),
        &jump.username,
        jump.auth_method,
        jump.password.as_deref(),
        jump.private_key_data.as_deref(),
        jump.passphrase.as_deref(),
        None,
        &jump.host,
        jump.port,
        known_hosts_path,
    )?;

    let client_stream = open_jump_bridge(&jump_session, jump_tcp, target_host, target_port)?;
    Ok((jump_session, client_stream))
}

fn open_jump_bridge(
    jump_session: &Session,
    jump_tcp: Arc<TcpStream>,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream, ConnectionError> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| ConnectionError::Other {
        message: format!("failed to bind local bridge socket: {e}"),
    })?;
    let local_port = listener
        .local_addr()
        .map_err(|e| ConnectionError::Other {
            message: format!("failed to get local bridge address: {e}"),
        })?
        .port();
    listener
        .set_nonblocking(true)
        .map_err(|e| ConnectionError::Other {
            message: format!("failed to set bridge listener nonblocking: {e}"),
        })?;

    // Open direct-tcpip through the jump host. The target hostname is resolved
    // by that host, which is why preflight reports local target DNS as delegated.
    let channel = jump_session
        .channel_direct_tcpip(target_host, target_port, Some(("127.0.0.1", local_port)))
        .map_err(|e| ConnectionError::Other {
            message: format!("failed to open direct-tcpip through jump host: {e}"),
        })?;

    // libssh2 serializes operations for a Session. In blocking mode the
    // channel -> TCP reader can hold that session while waiting for the target
    // server, preventing the TCP -> channel writer from forwarding the target
    // client's initial SSH handshake bytes. Keep the bridge channel
    // nonblocking so both directions can make progress on the shared session.
    jump_session.set_blocking(false);

    // Accept and bridge concurrently with the client connect below.
    let scoped = SCOPED_CONNECTION_IO.with(|slot| slot.borrow().clone());
    let worker_scope = scoped.clone();
    let terminal = terminal_deadline::bridge_context();
    let worker_terminal = terminal.clone();
    let bridge_session = jump_session.clone();
    let bridge_handle = thread::spawn(move || {
        match accept_bridge_with_timeout(
            &listener,
            Duration::from_secs(15),
            worker_scope.as_deref(),
            worker_terminal.as_ref(),
        ) {
            Ok(server_stream) => {
                if let Err(error) = bridge_channel_tcp(
                    bridge_session,
                    jump_tcp,
                    channel,
                    server_stream,
                    worker_scope.as_deref(),
                    worker_terminal.as_ref(),
                ) {
                    warn!("Jump host bridge thread ended with error: {error}");
                }
            }
            Err(error) => {
                warn!("Jump host bridge accept failed: {error}");
            }
        }
    });
    if let Some(context) = scoped {
        context
            .workers
            .lock()
            .expect("scoped worker registry")
            .push(bridge_handle);
    } else if let Some(context) = terminal {
        context.own_worker(bridge_handle);
    } else {
        // Long-lived ordinary terminal connections retain their existing owner.
        drop(bridge_handle);
    }

    let client_stream =
        TcpStream::connect(("127.0.0.1", local_port)).map_err(|e| ConnectionError::Other {
            message: format!("failed to connect to bridge socket: {e}"),
        })?;
    configure_tcp_stream(&client_stream).map_err(|e| ConnectionError::Other {
        message: format!("failed to configure bridge client socket: {e}"),
    })?;

    Ok(client_stream)
}

fn accept_bridge_with_timeout(
    listener: &TcpListener,
    timeout: Duration,
    scoped: Option<&ScopedConnectionIo>,
    terminal: Option<&terminal_deadline::BridgeCancellation>,
) -> Result<TcpStream, std::io::Error> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if scoped.is_some_and(ScopedConnectionIo::stopped)
            || terminal.is_some_and(terminal_deadline::BridgeCancellation::stopped)
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "scoped bridge stopped",
            ));
        }
        match listener.accept() {
            Ok((stream, _)) => return Ok(stream),
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if std::time::Instant::now() >= deadline {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "bridge accept timed out",
                    ));
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(e),
        }
    }
}

fn bridge_channel_tcp(
    jump_session: Session,
    jump_tcp: Arc<TcpStream>,
    mut channel: ssh2::Channel,
    mut tcp: TcpStream,
    scoped: Option<&ScopedConnectionIo>,
    terminal: Option<&terminal_deadline::BridgeCancellation>,
) -> Result<(), String> {
    tcp.set_nonblocking(true)
        .map_err(|error| format!("failed to set bridge TCP stream nonblocking: {error}"))?;

    // A Session owns one libssh2 transport and serializes every channel call.
    // Pump both directions on one thread so a blocking read can never hold the
    // session lock while the peer's SSH banner is waiting to be written. The
    // fixed buffers also keep backpressure bounded for long-lived sessions.
    let mut tcp_to_channel = [0u8; 64 * 1024];
    let mut tcp_to_channel_start = 0;
    let mut tcp_to_channel_end = 0;
    let mut channel_to_tcp = [0u8; 64 * 1024];
    let mut channel_to_tcp_start = 0;
    let mut channel_to_tcp_end = 0;
    let mut closing = false;
    let has_cancellation = scoped.is_some() || terminal.is_some();

    loop {
        if scoped.is_some_and(ScopedConnectionIo::stopped)
            || terminal.is_some_and(terminal_deadline::BridgeCancellation::stopped)
        {
            return Ok(());
        }
        let mut progressed = false;

        if !closing && tcp_to_channel_start == tcp_to_channel_end {
            tcp_to_channel_start = 0;
            tcp_to_channel_end = 0;
            match tcp.read(&mut tcp_to_channel) {
                Ok(0) => closing = true,
                Ok(count) => {
                    tcp_to_channel_end = count;
                    progressed = true;
                }
                Err(error) if is_bridge_retryable(&error) => {}
                Err(error) => return Err(format!("bridge TCP read failed: {error}")),
            }
        }

        if tcp_to_channel_start < tcp_to_channel_end {
            match channel.write(&tcp_to_channel[tcp_to_channel_start..tcp_to_channel_end]) {
                Ok(0) => return Err("bridge channel write returned zero bytes".to_string()),
                Ok(count) => {
                    tcp_to_channel_start += count;
                    progressed = true;
                }
                Err(error) if is_bridge_retryable(&error) => {}
                Err(error) => return Err(format!("bridge channel write failed: {error}")),
            }
        }

        if !closing && channel_to_tcp_start == channel_to_tcp_end {
            channel_to_tcp_start = 0;
            channel_to_tcp_end = 0;
            match channel.read(&mut channel_to_tcp) {
                Ok(0) => closing = true,
                Ok(count) => {
                    channel_to_tcp_end = count;
                    progressed = true;
                }
                Err(error) if is_bridge_retryable(&error) => {}
                Err(error) => return Err(format!("bridge channel read failed: {error}")),
            }
        }

        if channel_to_tcp_start < channel_to_tcp_end {
            match tcp.write(&channel_to_tcp[channel_to_tcp_start..channel_to_tcp_end]) {
                Ok(0) => return Err("bridge TCP write returned zero bytes".to_string()),
                Ok(count) => {
                    channel_to_tcp_start += count;
                    progressed = true;
                }
                Err(error) if is_bridge_retryable(&error) => {}
                Err(error) => return Err(format!("bridge TCP write failed: {error}")),
            }
        }

        if closing
            && tcp_to_channel_start == tcp_to_channel_end
            && channel_to_tcp_start == channel_to_tcp_end
        {
            return Ok(());
        }

        if !progressed {
            let want_tcp_read = !closing && tcp_to_channel_start == tcp_to_channel_end;
            let want_tcp_write = channel_to_tcp_start < channel_to_tcp_end;
            let want_channel_read = !closing && channel_to_tcp_start == channel_to_tcp_end;
            let want_channel_write = tcp_to_channel_start < tcp_to_channel_end;
            wait_bridge_io_ready(
                &tcp,
                jump_tcp.as_ref(),
                &jump_session,
                want_tcp_read,
                want_tcp_write,
                want_channel_read,
                want_channel_write,
                has_cancellation,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn wait_bridge_io_ready(
    local_tcp: &TcpStream,
    jump_tcp: &TcpStream,
    jump_session: &Session,
    want_tcp_read: bool,
    want_tcp_write: bool,
    want_channel_read: bool,
    want_channel_write: bool,
    has_cancellation: bool,
) {
    let directions = jump_session.block_directions();
    let (want_jump_read, want_jump_write, waiting_ssh_window) = match directions {
        ssh2::BlockDirections::Inbound => (true, false, false),
        ssh2::BlockDirections::Outbound => (false, true, false),
        ssh2::BlockDirections::Both => (true, true, false),
        ssh2::BlockDirections::None => (
            want_channel_read || want_channel_write,
            false,
            want_channel_write,
        ),
    };
    let timeout_ms = if waiting_ssh_window {
        JUMP_BRIDGE_WINDOW_POLL_TIMEOUT_MS
    } else if has_cancellation {
        JUMP_BRIDGE_CANCEL_POLL_TIMEOUT_MS
    } else {
        JUMP_BRIDGE_IDLE_POLL_TIMEOUT_MS
    };

    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let mut local_events: i16 = 0;
        if want_tcp_read {
            local_events |= libc::POLLIN;
        }
        if want_tcp_write {
            local_events |= libc::POLLOUT;
        }
        let mut jump_events: i16 = 0;
        if want_jump_read {
            jump_events |= libc::POLLIN;
        }
        if want_jump_write {
            jump_events |= libc::POLLOUT;
        }
        let mut fds = [
            libc::pollfd {
                fd: local_tcp.as_raw_fd(),
                events: local_events,
                revents: 0,
            },
            libc::pollfd {
                fd: jump_tcp.as_raw_fd(),
                events: jump_events,
                revents: 0,
            },
        ];
        // SAFETY: `fds` is a valid stack array of 2 initialized `pollfd` entries.
        let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) };
        if rc < 0 && std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            thread::sleep(JUMP_BRIDGE_RETRY_INTERVAL);
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Networking::WinSock::{WSAPoll, POLLRDNORM, POLLWRNORM, WSAPOLLFD};
        let mut local_events: i16 = 0;
        if want_tcp_read {
            local_events |= POLLRDNORM as i16;
        }
        if want_tcp_write {
            local_events |= POLLWRNORM as i16;
        }
        let mut jump_events: i16 = 0;
        if want_jump_read {
            jump_events |= POLLRDNORM as i16;
        }
        if want_jump_write {
            jump_events |= POLLWRNORM as i16;
        }
        let mut fds = [
            WSAPOLLFD {
                fd: local_tcp.as_raw_socket() as usize,
                events: local_events,
                revents: 0,
            },
            WSAPOLLFD {
                fd: jump_tcp.as_raw_socket() as usize,
                events: jump_events,
                revents: 0,
            },
        ];
        // SAFETY: `fds` is a valid stack array of 2 initialized `WSAPOLLFD` entries.
        let rc = unsafe { WSAPoll(fds.as_mut_ptr(), fds.len() as u32, timeout_ms) };
        if rc < 0 {
            thread::sleep(JUMP_BRIDGE_RETRY_INTERVAL);
        }
    }

    #[cfg(not(any(unix, windows)))]
    {
        let _ = (
            local_tcp,
            jump_tcp,
            want_tcp_read,
            want_tcp_write,
            want_jump_read,
            want_jump_write,
            timeout_ms,
        );
        thread::sleep(JUMP_BRIDGE_RETRY_INTERVAL);
    }
}

// Both sides of the jump bridge are nonblocking. WouldBlock is expected while
// either side is idle. TimedOut remains retryable for compatibility with any
// stream implementation that retains a socket timeout.
fn is_bridge_retryable(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
    )
}

const DEFAULT_OPENSSH_IDENTITY_FILES: [&str; 4] = ["id_ed25519", "id_ecdsa", "id_rsa", "id_dsa"];
const MAX_IDENTITY_FILE_BYTES: u64 = 65_536;
const MAX_EXPLICIT_IDENTITY_FILES: usize = 16;

fn resolve_home_dir() -> Option<std::path::PathBuf> {
    #[cfg(windows)]
    let keys = ["USERPROFILE", "HOME"];
    #[cfg(not(windows))]
    let keys = ["HOME"];

    for key in keys {
        if let Some(value) = std::env::var_os(key) {
            if !value.is_empty() {
                return Some(std::path::PathBuf::from(value));
            }
        }
    }
    None
}

fn try_identity_file_auth(
    session: &mut Session,
    username: &str,
    path: &Path,
    passphrase: Option<&str>,
) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_IDENTITY_FILE_BYTES {
        return false;
    }
    let Ok(key_data) = std::fs::read_to_string(path) else {
        return false;
    };
    session
        .userauth_pubkey_memory(username, None, &key_data, passphrase)
        .is_ok()
        && session.authenticated()
}

fn try_agent_auth(session: &mut Session, username: &str) -> Result<bool, String> {
    let Ok(mut agent) = session.agent() else {
        return Ok(false);
    };
    if agent.connect().is_err() || agent.list_identities().is_err() {
        return Ok(false);
    }
    let Ok(identities) = agent.identities() else {
        return Ok(false);
    };
    for identity in identities {
        if let Some(reason) = terminal_deadline::failure_reason() {
            return Err(reason);
        }
        if agent.userauth(username, &identity).is_ok() && session.authenticated() {
            return Ok(true);
        }
    }
    Ok(false)
}

#[allow(clippy::too_many_arguments)]
fn authenticate(
    session: &mut Session,
    host: &str,
    port: u16,
    username: &str,
    auth_method: AuthMethod,
    password: Option<&str>,
    private_key_data: Option<&str>,
    passphrase: Option<&str>,
    identity_files: Option<&[String]>,
) -> Result<(), ConnectionError> {
    match auth_method {
        AuthMethod::Auto => {
            let server_methods = session
                .auth_methods(username)
                .ok()
                .map(|methods| methods.to_string());
            if session.authenticated() {
                return Ok(());
            }
            let supports_pubkey = server_methods
                .as_deref()
                .is_none_or(|methods| methods.split(',').any(|item| item.trim() == "publickey"));
            let supports_password = server_methods
                .as_deref()
                .is_none_or(|methods| methods.split(',').any(|item| item.trim() == "password"));
            let supports_kbdint = server_methods.as_deref().is_some_and(|methods| {
                methods
                    .split(',')
                    .any(|item| item.trim() == "keyboard-interactive")
            });

            if supports_pubkey {
                if let Some(key_data) = private_key_data {
                    if session
                        .userauth_pubkey_memory(username, None, key_data, passphrase)
                        .is_ok()
                        && session.authenticated()
                    {
                        return Ok(());
                    }
                }

                let home_dir = resolve_home_dir();
                let mut attempted_paths = std::collections::HashSet::new();

                if let Some(files) = identity_files {
                    for raw in files.iter().take(MAX_EXPLICIT_IDENTITY_FILES) {
                        if let Some(reason) = terminal_deadline::failure_reason() {
                            return Err(ConnectionError::Other { message: reason });
                        }
                        let resolved = match &home_dir {
                            Some(home) => {
                                crate::openssh_config::resolve_identity_file_path(raw, home)
                            }
                            None => std::path::PathBuf::from(raw),
                        };
                        let dedup_key =
                            std::fs::canonicalize(&resolved).unwrap_or_else(|_| resolved.clone());
                        if !attempted_paths.insert(dedup_key) {
                            continue;
                        }
                        if try_identity_file_auth(session, username, &resolved, passphrase) {
                            return Ok(());
                        }
                    }
                }

                match try_agent_auth(session, username) {
                    Ok(true) => return Ok(()),
                    Ok(false) => {}
                    Err(message) => return Err(ConnectionError::Other { message }),
                }

                if let Some(home) = home_dir {
                    let ssh_dir = home.join(".ssh");
                    for filename in DEFAULT_OPENSSH_IDENTITY_FILES {
                        if let Some(reason) = terminal_deadline::failure_reason() {
                            return Err(ConnectionError::Other { message: reason });
                        }
                        let candidate = ssh_dir.join(filename);
                        if !candidate.is_file() {
                            continue;
                        }
                        let dedup_key =
                            std::fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
                        if !attempted_paths.insert(dedup_key) {
                            continue;
                        }
                        if try_identity_file_auth(session, username, &candidate, None) {
                            return Ok(());
                        }
                    }
                }
            }

            if let Some(password) = password.filter(|value| !value.is_empty()) {
                session
                    .userauth_password(username, password)
                    .map_err(|error| {
                        warn!(
                            "SSH authentication failed username={} method={}: {error}",
                            username,
                            auth_method.as_str()
                        );
                        ConnectionError::Other {
                            message: format!("password auth failed: {error}"),
                        }
                    })?;
            } else if supports_password {
                return Err(ConnectionError::PasswordRequired {
                    host: host.to_string(),
                    port,
                    username: username.to_string(),
                });
            } else if supports_kbdint {
                interactive_auth::authenticate(session, host, username)
                    .map_err(|message| ConnectionError::Other { message })?;
            } else {
                return Err(ConnectionError::Other {
                    message: "SSH authentication failed: no accepted keys or agent identities"
                        .into(),
                });
            }
        }
        AuthMethod::Password => {
            let password = password.ok_or_else(|| ConnectionError::Other {
                message: "password auth selected, but no password provided".to_string(),
            })?;
            session
                .userauth_password(username, password)
                .map_err(|error| {
                    warn!(
                        "SSH authentication failed username={} method={}: {error}",
                        username,
                        auth_method.as_str()
                    );
                    ConnectionError::Other {
                        message: format!("password auth failed: {error}"),
                    }
                })?;
        }
        AuthMethod::Key => {
            let key_data = private_key_data.ok_or_else(|| ConnectionError::Other {
                message: "private key auth selected, but no key data provided".to_string(),
            })?;
            session
                .userauth_pubkey_memory(username, None, key_data, passphrase)
                .map_err(|error| {
                    warn!(
                        "SSH authentication failed username={} method={} source=keychain: {error}",
                        username,
                        auth_method.as_str()
                    );
                    ConnectionError::Other {
                        message: format!("private key auth failed: {error}"),
                    }
                })?;
        }
        AuthMethod::Agent => {
            let mut agent = session.agent().map_err(|error| ConnectionError::Other {
                message: format!("SSH agent unavailable: {error}"),
            })?;
            agent.connect().map_err(|error| ConnectionError::Other {
                message: format!("SSH agent connection failed: {error}"),
            })?;
            agent
                .list_identities()
                .map_err(|error| ConnectionError::Other {
                    message: format!("SSH agent could not list identities: {error}"),
                })?;
            for identity in agent.identities().map_err(|error| ConnectionError::Other {
                message: format!("SSH agent identities unavailable: {error}"),
            })? {
                if let Some(reason) = terminal_deadline::failure_reason() {
                    return Err(ConnectionError::Other { message: reason });
                }
                if agent.userauth(username, &identity).is_ok() && session.authenticated() {
                    return Ok(());
                }
            }
            return Err(ConnectionError::Other {
                message: "SSH agent authentication failed: no accepted identities".into(),
            });
        }
        AuthMethod::KeyboardInteractive => {
            interactive_auth::authenticate(session, host, username)
                .map_err(|message| ConnectionError::Other { message })?;
        }
    }

    if session.authenticated() {
        Ok(())
    } else {
        Err(ConnectionError::Other {
            message: "ssh authentication failed".to_string(),
        })
    }
}

struct PreflightRecorder {
    operation_id: String,
    expected: Vec<ConnectionPreflightStepId>,
    steps: Vec<ConnectionPreflightStep>,
}

impl PreflightRecorder {
    fn new(operation_id: String, uses_jump_host: bool) -> Self {
        let mut expected = vec![
            ConnectionPreflightStepId::Dns,
            ConnectionPreflightStepId::Tcp,
        ];
        if uses_jump_host {
            expected.extend([
                ConnectionPreflightStepId::JumpHostKey,
                ConnectionPreflightStepId::JumpAuthentication,
                ConnectionPreflightStepId::JumpTunnel,
            ]);
        }
        expected.extend([
            ConnectionPreflightStepId::HostKey,
            ConnectionPreflightStepId::Authentication,
        ]);
        Self {
            operation_id,
            expected,
            steps: Vec::new(),
        }
    }

    fn push(
        &mut self,
        id: ConnectionPreflightStepId,
        status: ConnectionPreflightStepStatus,
        detail: impl Into<String>,
        endpoint: Option<(&str, u16)>,
        fingerprint: Option<String>,
        trustable: bool,
    ) {
        self.steps.push(ConnectionPreflightStep {
            id,
            status,
            detail: detail.into(),
            host: endpoint.map(|(host, _)| host.to_string()),
            port: endpoint.map(|(_, port)| port),
            fingerprint,
            trustable,
        });
    }

    fn finish(
        mut self,
        status: ConnectionPreflightStatus,
        blocked_reason: &str,
    ) -> ConnectionPreflightResult {
        let completed: Vec<_> = self.steps.iter().map(|step| step.id).collect();
        for id in self.expected.clone() {
            if !completed.contains(&id) {
                self.push(
                    id,
                    ConnectionPreflightStepStatus::Blocked,
                    blocked_reason,
                    None,
                    None,
                    false,
                );
            }
        }
        ConnectionPreflightResult {
            operation_id: self.operation_id,
            status,
            checked_at: crate::db::current_timestamp_ms(),
            steps: self.steps,
        }
    }
}

fn cancelled_preflight(recorder: PreflightRecorder) -> ConnectionPreflightResult {
    recorder.finish(
        ConnectionPreflightStatus::Cancelled,
        "Not run because the preflight was cancelled by the user.",
    )
}

fn verify_preflight_host_key(
    recorder: &mut PreflightRecorder,
    id: ConnectionPreflightStepId,
    session: &Session,
    host: &str,
    port: u16,
    known_hosts_path: &Path,
) -> Option<ConnectionPreflightStatus> {
    let result = match check_host_key_against_file(session, host, port, known_hosts_path) {
        Ok(result) | Err(result) => result,
    };
    match result.status {
        HostKeyCheckStatus::Match => {
            recorder.push(
                id,
                ConnectionPreflightStepStatus::Passed,
                "The presented host key matches the trusted key.",
                Some((host, port)),
                result.fingerprint,
                false,
            );
            None
        }
        HostKeyCheckStatus::NotFound => {
            recorder.push(
                id,
                ConnectionPreflightStepStatus::Warning,
                result.message.unwrap_or_else(|| {
                    "The host key is not trusted yet; credentials were not sent.".to_string()
                }),
                Some((host, port)),
                result.fingerprint,
                true,
            );
            Some(ConnectionPreflightStatus::Attention)
        }
        HostKeyCheckStatus::Mismatch => {
            recorder.push(
                id,
                ConnectionPreflightStepStatus::Failed,
                result.message.unwrap_or_else(|| {
                    "The presented host key does not match the trusted key.".to_string()
                }),
                Some((host, port)),
                result.fingerprint,
                false,
            );
            Some(ConnectionPreflightStatus::Failed)
        }
        HostKeyCheckStatus::Failure => {
            recorder.push(
                id,
                ConnectionPreflightStepStatus::Failed,
                result
                    .message
                    .unwrap_or_else(|| "The host key could not be verified.".to_string()),
                Some((host, port)),
                result.fingerprint,
                false,
            );
            Some(ConnectionPreflightStatus::Failed)
        }
    }
}

/// Performs an explicit, read-only connection preflight. Credentials are only
/// sent after the corresponding host key is already trusted.
pub(crate) fn preflight_connection(
    request: RemoteConnectionRequest,
    operation_id: String,
    known_hosts_path: &Path,
    cancel_flag: &AtomicBool,
) -> ConnectionPreflightResult {
    let uses_jump_host = request.jump_host.is_some();
    let mut recorder = PreflightRecorder::new(operation_id, uses_jump_host);
    if let Err(message) = validate_connection_fields(&request.host, &request.username) {
        recorder.push(
            ConnectionPreflightStepId::Dns,
            ConnectionPreflightStepStatus::Failed,
            message,
            Some((&request.host, request.port)),
            None,
            false,
        );
        return recorder.finish(
            ConnectionPreflightStatus::Failed,
            "Not run because validation failed.",
        );
    }
    if let Some(jump) = &request.jump_host {
        if let Err(message) = validate_connection_fields(&jump.host, &jump.username) {
            recorder.push(
                ConnectionPreflightStepId::Dns,
                ConnectionPreflightStepStatus::Failed,
                message,
                Some((&jump.host, jump.port)),
                None,
                false,
            );
            return recorder.finish(
                ConnectionPreflightStatus::Failed,
                "Not run because jump-host validation failed.",
            );
        }
    }
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return cancelled_preflight(recorder);
    }

    let (network_host, network_port) = request
        .jump_host
        .as_ref()
        .map_or((&request.host, request.port), |jump| {
            (&jump.host, jump.port)
        });
    let addresses = match resolve_socket_addresses(network_host, network_port) {
        Ok(addresses) => addresses,
        Err(message) => {
            recorder.push(
                ConnectionPreflightStepId::Dns,
                ConnectionPreflightStepStatus::Failed,
                message,
                Some((network_host, network_port)),
                None,
                false,
            );
            return recorder.finish(
                ConnectionPreflightStatus::Failed,
                "Not run because name resolution failed.",
            );
        }
    };
    let address_summary = addresses
        .iter()
        .take(4)
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let dns_detail = if uses_jump_host {
        format!(
            "Jump host resolved to {address_summary}. Target DNS resolution is delegated through the jump tunnel."
        )
    } else {
        format!("Resolved to {address_summary}.")
    };
    recorder.push(
        ConnectionPreflightStepId::Dns,
        ConnectionPreflightStepStatus::Passed,
        dns_detail,
        Some((network_host, network_port)),
        None,
        false,
    );
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return cancelled_preflight(recorder);
    }

    let tcp = match connect_tcp_stream(network_host, network_port) {
        Ok(tcp) => tcp,
        Err(message) => {
            recorder.push(
                ConnectionPreflightStepId::Tcp,
                ConnectionPreflightStepStatus::Failed,
                message,
                Some((network_host, network_port)),
                None,
                false,
            );
            return recorder.finish(
                ConnectionPreflightStatus::Failed,
                "Not run because TCP connectivity failed.",
            );
        }
    };
    recorder.push(
        ConnectionPreflightStepId::Tcp,
        ConnectionPreflightStepStatus::Passed,
        "The SSH TCP port accepted a connection.",
        Some((network_host, network_port)),
        None,
        false,
    );
    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return cancelled_preflight(recorder);
    }

    let endpoint_tcp = Arc::new(tcp);
    let endpoint_session =
        match open_handshaken_session_shared(Arc::clone(&endpoint_tcp), network_host, network_port)
        {
            Ok(session) => session,
            Err(error) => {
                let id = if uses_jump_host {
                    ConnectionPreflightStepId::JumpHostKey
                } else {
                    ConnectionPreflightStepId::HostKey
                };
                recorder.push(
                    id,
                    ConnectionPreflightStepStatus::Failed,
                    error.message(),
                    Some((network_host, network_port)),
                    None,
                    false,
                );
                return recorder.finish(
                    ConnectionPreflightStatus::Failed,
                    "Not run because the SSH handshake failed.",
                );
            }
        };

    if let Some(jump) = &request.jump_host {
        if let Some(status) = verify_preflight_host_key(
            &mut recorder,
            ConnectionPreflightStepId::JumpHostKey,
            &endpoint_session,
            &jump.host,
            jump.port,
            known_hosts_path,
        ) {
            return recorder.finish(status, "Not run because the jump-host key is not trusted.");
        }
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return cancelled_preflight(recorder);
        }
        let mut jump_session = endpoint_session;
        if let Err(error) = authenticate(
            &mut jump_session,
            &jump.host,
            jump.port,
            &jump.username,
            jump.auth_method,
            jump.password.as_deref(),
            jump.private_key_data.as_deref(),
            jump.passphrase.as_deref(),
            None,
        ) {
            let message = error.message();
            if cancel_flag.load(AtomicOrdering::SeqCst) || message == interactive_auth::CANCELLED {
                return cancelled_preflight(recorder);
            }
            recorder.push(
                ConnectionPreflightStepId::JumpAuthentication,
                ConnectionPreflightStepStatus::Failed,
                message,
                Some((&jump.host, jump.port)),
                None,
                false,
            );
            return recorder.finish(
                ConnectionPreflightStatus::Failed,
                "Not run because jump-host authentication failed.",
            );
        }
        recorder.push(
            ConnectionPreflightStepId::JumpAuthentication,
            ConnectionPreflightStepStatus::Passed,
            "Jump-host authentication succeeded.",
            Some((&jump.host, jump.port)),
            None,
            false,
        );
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return cancelled_preflight(recorder);
        }
        let target_tcp =
            match open_jump_bridge(&jump_session, endpoint_tcp, &request.host, request.port) {
                Ok(tcp) => tcp,
                Err(error) => {
                    recorder.push(
                        ConnectionPreflightStepId::JumpTunnel,
                        ConnectionPreflightStepStatus::Failed,
                        error.message(),
                        Some((&request.host, request.port)),
                        None,
                        false,
                    );
                    return recorder.finish(
                        ConnectionPreflightStatus::Failed,
                        "Not run because the jump tunnel failed.",
                    );
                }
            };
        recorder.push(
            ConnectionPreflightStepId::JumpTunnel,
            ConnectionPreflightStepStatus::Passed,
            "The jump host opened a direct TCP tunnel to the target.",
            Some((&request.host, request.port)),
            None,
            false,
        );
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return cancelled_preflight(recorder);
        }
        let mut target_session =
            match open_handshaken_session(target_tcp, &request.host, request.port) {
                Ok(session) => session,
                Err(error) => {
                    recorder.push(
                        ConnectionPreflightStepId::HostKey,
                        ConnectionPreflightStepStatus::Failed,
                        error.message(),
                        Some((&request.host, request.port)),
                        None,
                        false,
                    );
                    return recorder.finish(
                        ConnectionPreflightStatus::Failed,
                        "Not run because the target SSH handshake failed.",
                    );
                }
            };
        if let Some(status) = verify_preflight_host_key(
            &mut recorder,
            ConnectionPreflightStepId::HostKey,
            &target_session,
            &request.host,
            request.port,
            known_hosts_path,
        ) {
            return recorder.finish(
                status,
                "Authentication was not attempted because the target key is not trusted.",
            );
        }
        if let Err(error) = authenticate(
            &mut target_session,
            &request.host,
            request.port,
            &request.username,
            request.auth_method,
            request.password.as_deref(),
            request.private_key_data.as_deref(),
            request.passphrase.as_deref(),
            request.identity_files.as_deref(),
        ) {
            let message = error.message();
            if cancel_flag.load(AtomicOrdering::SeqCst) || message == interactive_auth::CANCELLED {
                return cancelled_preflight(recorder);
            }
            recorder.push(
                ConnectionPreflightStepId::Authentication,
                ConnectionPreflightStepStatus::Failed,
                message,
                Some((&request.host, request.port)),
                None,
                false,
            );
            return recorder.finish(
                ConnectionPreflightStatus::Failed,
                "Connection preflight failed.",
            );
        }
    } else {
        let mut target_session = endpoint_session;
        if let Some(status) = verify_preflight_host_key(
            &mut recorder,
            ConnectionPreflightStepId::HostKey,
            &target_session,
            &request.host,
            request.port,
            known_hosts_path,
        ) {
            return recorder.finish(
                status,
                "Authentication was not attempted because the host key is not trusted.",
            );
        }
        if let Err(error) = authenticate(
            &mut target_session,
            &request.host,
            request.port,
            &request.username,
            request.auth_method,
            request.password.as_deref(),
            request.private_key_data.as_deref(),
            request.passphrase.as_deref(),
            request.identity_files.as_deref(),
        ) {
            let message = error.message();
            if cancel_flag.load(AtomicOrdering::SeqCst) || message == interactive_auth::CANCELLED {
                return cancelled_preflight(recorder);
            }
            recorder.push(
                ConnectionPreflightStepId::Authentication,
                ConnectionPreflightStepStatus::Failed,
                message,
                Some((&request.host, request.port)),
                None,
                false,
            );
            return recorder.finish(
                ConnectionPreflightStatus::Failed,
                "Connection preflight failed.",
            );
        }
    }

    recorder.push(
        ConnectionPreflightStepId::Authentication,
        ConnectionPreflightStepStatus::Passed,
        "SSH authentication succeeded. No shell or remote command was started.",
        Some((&request.host, request.port)),
        None,
        false,
    );
    recorder.finish(
        ConnectionPreflightStatus::Passed,
        "Connection preflight completed.",
    )
}

#[cfg(test)]
mod tests {
    include!("tests/connection.rs");
}

// Scoped native readers own every socket until the operation has joined. Closing
// those sockets interrupts libssh2 handshake/authentication/SFTP, rather than
// merely abandoning a blocked worker when a Tokio timeout fires.
// libssh2 and cancellation must address the same OS socket. In particular,
// Winsock shutdown of a WSADuplicateSocket handle can report NotConnected while
// the original SSH transport remains open.
struct SharedTcpStream(Arc<TcpStream>);

#[cfg(windows)]
impl std::os::windows::io::AsRawSocket for SharedTcpStream {
    fn as_raw_socket(&self) -> std::os::windows::io::RawSocket {
        std::os::windows::io::AsRawSocket::as_raw_socket(self.0.as_ref())
    }
}

#[cfg(unix)]
impl std::os::fd::AsRawFd for SharedTcpStream {
    fn as_raw_fd(&self) -> std::os::fd::RawFd {
        std::os::fd::AsRawFd::as_raw_fd(self.0.as_ref())
    }
}

struct ScopedConnectionIo {
    cancellation: tokio_util::sync::CancellationToken,
    deadline: std::time::Instant,
    sockets: Mutex<Vec<Arc<TcpStream>>>,
    workers: Mutex<Vec<thread::JoinHandle<()>>>,
    finished: AtomicBool,
}
impl ScopedConnectionIo {
    fn stopped(&self) -> bool {
        self.finished.load(AtomicOrdering::SeqCst)
            || self.cancellation.is_cancelled()
            || std::time::Instant::now() >= self.deadline
    }
}
thread_local! { static SCOPED_CONNECTION_IO: std::cell::RefCell<Option<Arc<ScopedConnectionIo>>> = const { std::cell::RefCell::new(None) }; }
struct ScopedConnectionReset(Arc<ScopedConnectionIo>);
impl Drop for ScopedConnectionReset {
    fn drop(&mut self) {
        self.0.finished.store(true, AtomicOrdering::SeqCst);
        if let Ok(sockets) = self.0.sockets.lock() {
            for socket in sockets.iter() {
                let _ = socket.shutdown(std::net::Shutdown::Both);
            }
        }
        if let Ok(mut workers) = self.0.workers.lock() {
            for worker in workers.drain(..) {
                let _ = worker.join();
            }
        }
        SCOPED_CONNECTION_IO.with(|slot| *slot.borrow_mut() = None);
    }
}
pub(crate) fn with_scoped_connection_io<T>(
    cancellation: tokio_util::sync::CancellationToken,
    deadline: std::time::Instant,
    operation: impl FnOnce() -> T,
) -> T {
    let context = Arc::new(ScopedConnectionIo {
        cancellation,
        deadline,
        sockets: Mutex::new(Vec::new()),
        workers: Mutex::new(Vec::new()),
        finished: AtomicBool::new(false),
    });
    SCOPED_CONNECTION_IO.with(|slot| {
        assert!(slot.borrow().is_none(), "nested scoped connection");
        *slot.borrow_mut() = Some(context.clone());
    });
    std::thread::scope(|scope| {
        let context = context.clone();
        scope.spawn(move || {
            while !context.finished.load(AtomicOrdering::SeqCst) {
                if context.cancellation.is_cancelled()
                    || std::time::Instant::now() >= context.deadline
                {
                    if let Ok(sockets) = context.sockets.lock() {
                        for socket in sockets.iter() {
                            let _ = socket.shutdown(std::net::Shutdown::Both);
                        }
                    }
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        });
        let _reset = ScopedConnectionReset(context_clone());
        operation()
    })
}
fn context_clone() -> Arc<ScopedConnectionIo> {
    SCOPED_CONNECTION_IO.with(|s| {
        s.borrow()
            .as_ref()
            .expect("scoped connection context")
            .clone()
    })
}
#[test]
fn skill_scoped_connection_cancellation_and_deadline_join_stalled_handshake() {
    for cancel in [true, false] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let token = tokio_util::sync::CancellationToken::new();
        let server_token = token.clone();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut bytes = [0; 1024];
            let _ = socket.read(&mut bytes).unwrap();
            if cancel {
                server_token.cancel();
            }
            // The owner must close its socket and join; no server response releases it.
            assert_eq!(socket.read(&mut bytes).unwrap_or(0), 0);
        });
        let started = std::time::Instant::now();
        let result = with_scoped_connection_io(token, started + Duration::from_millis(200), || {
            open_handshaken_session(
                TcpStream::connect(address).unwrap(),
                "127.0.0.1",
                address.port(),
            )
        });
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        server.join().unwrap();
        assert!(SCOPED_CONNECTION_IO.with(|slot| slot.borrow().is_none()));
    }
}
fn register_scoped_socket(tcp: &Arc<TcpStream>) -> Result<(), String> {
    terminal_deadline::register(tcp)?;
    SCOPED_CONNECTION_IO.with(|slot| {
        if let Some(context) = slot.borrow().as_ref() {
            if context.cancellation.is_cancelled() || std::time::Instant::now() >= context.deadline
            {
                return Err("scoped connection cancelled or timed out".into());
            }
            context
                .sockets
                .lock()
                .map_err(|_| "scoped socket registry unavailable")?
                .push(Arc::clone(tcp));
        }
        Ok(())
    })
}

#[test]
fn skill_scoped_connection_joins_bridge_workers_before_return() {
    let finished = Arc::new(AtomicBool::new(false));
    let observed = finished.clone();
    with_scoped_connection_io(
        tokio_util::sync::CancellationToken::new(),
        std::time::Instant::now() + Duration::from_secs(1),
        || {
            let context = context_clone();
            let worker_context = context.clone();
            let worker = thread::spawn(move || {
                while !worker_context.stopped() {
                    thread::yield_now();
                }
                observed.store(true, AtomicOrdering::SeqCst);
            });
            context.workers.lock().unwrap().push(worker);
        },
    );
    assert!(finished.load(AtomicOrdering::SeqCst));
}
