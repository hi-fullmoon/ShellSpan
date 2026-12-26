use crate::llm::runtime::LlmRuntime;
use log::info;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Read;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::process::{Command, Stdio};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use sysinfo::Networks;
use tauri::State;
use url::Url;

const UPDATER_ENDPOINT: &str =
    "https://github.com/hi-fullmoon/ShellSpan/releases/latest/download/latest.json";
const DEFAULT_PROBE_TIMEOUT_MS: u64 = 5_000;
const MIN_PROBE_TIMEOUT_MS: u64 = 1_000;
const MAX_PROBE_TIMEOUT_MS: u64 = 15_000;
const EGRESS_IP_TIMEOUT: Duration = Duration::from_secs(4);
const SELF_CHECK_DNS_TIMEOUT: Duration = Duration::from_secs(4);
const SELF_CHECK_HTTP_TIMEOUT: Duration = Duration::from_secs(6);
const PING_COUNT: u8 = 4;
const PING_DEADLINE: Duration = Duration::from_secs(12);
const TRACEROUTE_MAX_HOPS: u8 = 15;
const TRACEROUTE_DEADLINE: Duration = Duration::from_secs(20);
const MAX_OPERATION_ID_LEN: usize = 128;
const MAX_TARGET_LEN: usize = 512;
const MAX_HOST_LEN: usize = 253;

const MAX_SUBPROCESS_OUTPUT_BYTES: u64 = 256 * 1024;

pub(crate) struct CancelSignal {
    cancelled: AtomicBool,
    notify: tokio::sync::Notify,
}

impl CancelSignal {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        loop {
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
            if self.is_cancelled() {
                return;
            }
        }
    }
}

async fn await_or_cancel<F, T>(cancel: &CancelSignal, fut: F) -> Option<T>
where
    F: std::future::Future<Output = T>,
{
    tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        output = fut => Some(output),
    }
}

#[derive(Default)]
pub(crate) struct NetworkDiagnosticsCancellationRegistry {
    operations: Mutex<HashMap<String, Arc<CancelSignal>>>,
}

impl NetworkDiagnosticsCancellationRegistry {
    pub(crate) fn register(&self, operation_id: String) -> Result<Arc<CancelSignal>, String> {
        validate_operation_id(&operation_id)?;
        let mut ops = self
            .operations
            .lock()
            .map_err(|_| "network diagnostics registry poisoned".to_string())?;
        if let Some(previous) = ops.get(&operation_id) {
            previous.cancel();
        }
        let signal = Arc::new(CancelSignal::new());
        ops.insert(operation_id, Arc::clone(&signal));
        Ok(signal)
    }

    pub(crate) fn cancel(&self, operation_id: &str) -> Result<(), String> {
        validate_operation_id(operation_id)?;
        let ops = self
            .operations
            .lock()
            .map_err(|_| "network diagnostics registry poisoned".to_string())?;
        if let Some(signal) = ops.get(operation_id) {
            signal.cancel();
        }
        Ok(())
    }

    pub(crate) fn remove_if_same(&self, operation_id: &str, signal: &Arc<CancelSignal>) {
        if let Ok(mut ops) = self.operations.lock() {
            if ops
                .get(operation_id)
                .is_some_and(|current| Arc::ptr_eq(current, signal))
            {
                ops.remove(operation_id);
            }
        }
    }
}

struct OperationGuard<'a> {
    registry: &'a NetworkDiagnosticsCancellationRegistry,
    operation_id: String,
    signal: Arc<CancelSignal>,
}

impl<'a> OperationGuard<'a> {
    fn new(
        registry: &'a NetworkDiagnosticsCancellationRegistry,
        operation_id: String,
    ) -> Result<(Self, Arc<CancelSignal>), String> {
        let signal = registry.register(operation_id.clone())?;
        Ok((
            Self {
                registry,
                operation_id,
                signal: Arc::clone(&signal),
            },
            signal,
        ))
    }
}

impl Drop for OperationGuard<'_> {
    fn drop(&mut self) {
        self.registry
            .remove_if_same(&self.operation_id, &self.signal);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum NetworkCheckStatus {
    Passed,
    Warning,
    Failed,
    Skipped,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalNetworkInterface {
    pub name: String,
    pub ipv4: Vec<String>,
    pub ipv6: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mac: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DetectedProxyEntry {
    pub source: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkEgressIpResult {
    pub status: NetworkCheckStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkEnvironmentResult {
    pub interfaces: Vec<LocalNetworkInterface>,
    pub proxies: Vec<DetectedProxyEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub egress_ip: Option<NetworkEgressIpResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SelfCheckCategory {
    LocalDns,
    Updater,
    AiRoute,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkSelfCheckItem {
    pub id: String,
    pub category: SelfCheckCategory,
    pub label: String,
    pub target: String,
    pub status: NetworkCheckStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkSelfCheckResult {
    pub items: Vec<NetworkSelfCheckItem>,
    pub cancelled: bool,
    pub total_latency_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkProbeChecks {
    #[serde(default = "default_true")]
    pub dns: bool,
    #[serde(default = "default_true")]
    pub tcp: bool,
    #[serde(default = "default_true")]
    pub ping: bool,
    #[serde(default = "default_true")]
    pub http: bool,
    #[serde(default = "default_true")]
    pub traceroute: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkProbeRequest {
    pub operation_id: String,
    pub target: String,
    #[serde(default)]
    pub port: Option<u16>,
    pub checks: NetworkProbeChecks,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DnsProbeResult {
    pub status: NetworkCheckStatus,
    pub latency_ms: u64,
    pub ipv4: Vec<String>,
    pub ipv6: Vec<String>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TcpProbeResult {
    pub status: NetworkCheckStatus,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PingProbeResult {
    pub status: NetworkCheckStatus,
    pub transmitted: u32,
    pub received: u32,
    pub loss_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avg_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jitter_ms: Option<f64>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HttpProbeResult {
    pub status: NetworkCheckStatus,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    pub is_tls: bool,
    pub final_url: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TracerouteHop {
    pub hop: u8,
    pub address: String,
    pub rtts_ms: Vec<Option<f64>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TracerouteProbeResult {
    pub status: NetworkCheckStatus,
    pub latency_ms: u64,
    pub hops: Vec<TracerouteHop>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NetworkProbeResult {
    pub target: String,
    pub host: String,
    pub port: u16,
    pub http_url: String,
    pub cancelled: bool,
    pub total_latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dns: Option<DnsProbeResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tcp: Option<TcpProbeResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ping: Option<PingProbeResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http: Option<HttpProbeResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub traceroute: Option<TracerouteProbeResult>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NormalizedTarget {
    display_target: String,
    host: String,
    port: u16,
    http_url: String,
    is_ip_literal: bool,
}

fn validate_operation_id(operation_id: &str) -> Result<(), String> {
    let trimmed = operation_id.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_OPERATION_ID_LEN
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
    {
        return Err("invalid network diagnostics operation id".to_string());
    }
    Ok(())
}

fn validate_host_string(host: &str) -> Result<bool, String> {
    if host.is_empty() || host.len() > MAX_HOST_LEN {
        return Err("target host is empty or too long".to_string());
    }
    if host.starts_with('-') {
        return Err("target host cannot start with '-'".to_string());
    }
    if host.parse::<IpAddr>().is_ok() {
        return Ok(true);
    }
    if host.contains("..") || host.starts_with('.') || host.ends_with('.') {
        return Err("target host contains invalid dot sequence".to_string());
    }
    if !host
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
    {
        return Err("target host contains unsupported characters".to_string());
    }
    Ok(false)
}

fn format_host_for_url(host: &str) -> String {
    if host.parse::<Ipv6Addr>().is_ok() {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

fn sanitize_url_credentials(raw: &str) -> String {
    if raw.contains("://") {
        if let Ok(mut parsed) = Url::parse(raw) {
            if !parsed.username().is_empty() || parsed.password().is_some() {
                let _ = parsed.set_username("***");
                let _ = parsed.set_password(None);
            }
            return parsed.to_string();
        }
    }
    if let Some(at_idx) = raw.rfind('@') {
        if let Some(scheme_idx) = raw.find("://") {
            if scheme_idx + 3 < at_idx {
                return format!("{}://***@{}", &raw[..scheme_idx], &raw[at_idx + 1..]);
            }
        }
        return format!("***@{}", &raw[at_idx + 1..]);
    }
    raw.to_string()
}

#[cfg(any(target_os = "windows", test))]
fn sanitize_windows_proxy_server(raw: &str) -> String {
    raw.split(';')
        .map(|segment| {
            let trimmed = segment.trim();
            if let Some((proto, target)) = trimmed.split_once('=') {
                format!(
                    "{}={}",
                    proto.trim(),
                    sanitize_url_credentials(target.trim())
                )
            } else {
                sanitize_url_credentials(trimmed)
            }
        })
        .collect::<Vec<_>>()
        .join(";")
}

fn parse_target(raw_target: &str, port_override: Option<u16>) -> Result<NormalizedTarget, String> {
    let trimmed = raw_target.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TARGET_LEN {
        return Err("target must not be empty or exceed 512 characters".to_string());
    }
    if trimmed.chars().any(|ch| {
        ch.is_control() || ch.is_whitespace() || matches!(ch, ';' | '|' | '&' | '$' | '`')
    }) {
        return Err("target contains invalid characters".to_string());
    }
    if let Some(port) = port_override {
        if port == 0 {
            return Err("port must be between 1 and 65535".to_string());
        }
    }

    if trimmed.contains("://") {
        let mut parsed = Url::parse(trimmed).map_err(|_| "invalid URL format".to_string())?;
        match parsed.scheme() {
            "http" | "https" => {}
            _ => return Err("only http and https URLs are supported".to_string()),
        }
        let raw_host = parsed
            .host_str()
            .ok_or_else(|| "URL must contain a valid host".to_string())?;
        let host = raw_host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_string();
        let is_ip_literal = validate_host_string(&host)?;
        let default_port = parsed.port_or_known_default().unwrap_or(443);
        let port = port_override.unwrap_or(default_port);

        if !parsed.username().is_empty() || parsed.password().is_some() {
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
        }
        if port_override.is_some() && port_override != parsed.port_or_known_default() {
            let _ = parsed.set_port(Some(port));
        }

        let http_url = parsed.to_string();
        return Ok(NormalizedTarget {
            display_target: http_url.clone(),
            host,
            port,
            http_url,
            is_ip_literal,
        });
    }

    // Handle inputs with a path like `example.com/health`
    if trimmed.contains('/') {
        let candidate = format!("https://{trimmed}");
        return parse_target(&candidate, port_override);
    }

    let (host, embedded_port) = if let Some(rest) = trimmed.strip_prefix('[') {
        let close = rest
            .find(']')
            .ok_or_else(|| "invalid IPv6 bracket syntax".to_string())?;
        let ipv6_part = &rest[..close];
        let after = &rest[close + 1..];
        let port = if after.is_empty() {
            None
        } else if let Some(port_str) = after.strip_prefix(':') {
            let parsed_port = port_str
                .parse::<u16>()
                .map_err(|_| "invalid port number".to_string())?;
            if parsed_port == 0 {
                return Err("port must be between 1 and 65535".to_string());
            }
            Some(parsed_port)
        } else {
            return Err("invalid host:port syntax".to_string());
        };
        (ipv6_part.to_string(), port)
    } else if trimmed.parse::<Ipv6Addr>().is_ok() {
        (trimmed.to_string(), None)
    } else if let Some((h, p)) = trimmed.rsplit_once(':') {
        let parsed_port = p
            .parse::<u16>()
            .map_err(|_| "invalid port number".to_string())?;
        if parsed_port == 0 {
            return Err("port must be between 1 and 65535".to_string());
        }
        (h.to_string(), Some(parsed_port))
    } else {
        (trimmed.to_string(), None)
    };

    let is_ip_literal = validate_host_string(&host)?;
    let port = port_override.or(embedded_port).unwrap_or(443);
    let url_host = format_host_for_url(&host);
    let scheme = if matches!(port, 80 | 8000 | 8080 | 3000 | 11434) {
        "http"
    } else {
        "https"
    };
    let http_url = match (scheme, port) {
        ("http", 80) => format!("http://{url_host}/"),
        ("https", 443) => format!("https://{url_host}/"),
        _ => format!("{scheme}://{url_host}:{port}/"),
    };

    Ok(NormalizedTarget {
        display_target: trimmed.to_string(),
        host,
        port,
        http_url,
        is_ip_literal,
    })
}

fn is_loopback_interface_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "lo"
        || lower
            .strip_prefix("lo")
            .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))
}

fn is_placeholder_mac(mac: &str) -> bool {
    let lower = mac.to_ascii_lowercase();
    lower.is_empty() || lower == "00:00:00:00:00:00" || lower == "02:00:00:00:00:00"
}

fn is_link_local_ipv6_str(ip: &str) -> bool {
    ip.parse::<Ipv6Addr>()
        .is_ok_and(|addr| (addr.segments()[0] & 0xffc0) == 0xfe80)
}

fn collect_local_interfaces() -> Vec<LocalNetworkInterface> {
    let networks = Networks::new_with_refreshed_list();
    let mut results = Vec::new();

    for (name, data) in &networks {
        if is_loopback_interface_name(name) {
            continue;
        }
        let mut ipv4 = BTreeSet::new();
        let mut ipv6 = BTreeSet::new();
        for ip_net in data.ip_networks() {
            let ip = ip_net.addr;
            if ip.is_loopback() || ip.is_unspecified() {
                continue;
            }
            match ip {
                IpAddr::V4(v4) => {
                    ipv4.insert(v4.to_string());
                }
                IpAddr::V6(v6) => {
                    ipv6.insert(v6.to_string());
                }
            }
        }
        if ipv4.is_empty() && ipv6.is_empty() {
            continue;
        }
        let mac_str = data.mac_address().to_string();
        let mac = if is_placeholder_mac(&mac_str) {
            None
        } else {
            Some(mac_str)
        };
        results.push(LocalNetworkInterface {
            name: name.to_string(),
            ipv4: ipv4.into_iter().collect(),
            ipv6: ipv6.into_iter().collect(),
            mac,
        });
    }

    results.sort_by(|a, b| {
        let a_has_global_v6 = a.ipv6.iter().any(|ip| !is_link_local_ipv6_str(ip));
        let b_has_global_v6 = b.ipv6.iter().any(|ip| !is_link_local_ipv6_str(ip));
        a.ipv4
            .is_empty()
            .cmp(&b.ipv4.is_empty())
            .then_with(|| b_has_global_v6.cmp(&a_has_global_v6))
            .then_with(|| a.name.cmp(&b.name))
    });
    results
}

fn detect_env_proxies() -> Vec<DetectedProxyEntry> {
    const KEYS: [(&str, &str); 4] = [
        ("HTTPS_PROXY", "https_proxy"),
        ("HTTP_PROXY", "http_proxy"),
        ("ALL_PROXY", "all_proxy"),
        ("NO_PROXY", "no_proxy"),
    ];
    let mut entries = Vec::new();
    for (upper, lower) in KEYS {
        let val = std::env::var(upper)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| std::env::var(lower).ok().filter(|v| !v.trim().is_empty()));
        if let Some(raw) = val {
            let value = if upper == "NO_PROXY" {
                raw.trim().to_string()
            } else {
                sanitize_url_credentials(raw.trim())
            };
            entries.push(DetectedProxyEntry {
                source: upper.to_string(),
                value,
            });
        }
    }
    entries
}

#[cfg(target_os = "macos")]
fn parse_scutil_proxy_output(output: &str) -> Vec<DetectedProxyEntry> {
    let mut map = HashMap::<String, String>::new();
    for line in output.lines() {
        if let Some((k, v)) = line.split_once(':') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    let mut entries = Vec::new();
    let specs = [
        ("HTTPEnable", "HTTPProxy", "HTTPPort", "http", "System HTTP"),
        (
            "HTTPSEnable",
            "HTTPSProxy",
            "HTTPSPort",
            "http",
            "System HTTPS",
        ),
        (
            "SOCKSEnable",
            "SOCKSProxy",
            "SOCKSPort",
            "socks5",
            "System SOCKS",
        ),
    ];
    for (enable_key, host_key, port_key, scheme, label) in specs {
        if map.get(enable_key).map(String::as_str) == Some("1") {
            if let Some(host) = map.get(host_key).filter(|h| !h.is_empty()) {
                let value = match map.get(port_key).filter(|p| !p.is_empty()) {
                    Some(port) => format!("{scheme}://{host}:{port}"),
                    None => format!("{scheme}://{host}"),
                };
                entries.push(DetectedProxyEntry {
                    source: label.to_string(),
                    value: sanitize_url_credentials(&value),
                });
            }
        }
    }
    entries
}

fn detect_system_proxies() -> Vec<DetectedProxyEntry> {
    let mut entries = detect_env_proxies();

    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = Command::new("scutil").arg("--proxy").output() {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                for entry in parse_scutil_proxy_output(&text) {
                    if !entries.iter().any(|existing| {
                        existing.source == entry.source && existing.value == entry.value
                    }) {
                        entries.push(entry);
                    }
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = Command::new("reg");
        cmd.args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ])
        .creation_flags(CREATE_NO_WINDOW);
        if let Ok(output) = cmd.output() {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                let mut enabled = false;
                let mut server: Option<String> = None;
                for line in text.lines() {
                    let trimmed = line.trim();
                    if trimmed.starts_with("ProxyEnable") && trimmed.ends_with("0x1") {
                        enabled = true;
                    } else if trimmed.starts_with("ProxyServer") {
                        if let Some(val) = trimmed.split_whitespace().last() {
                            server = Some(val.to_string());
                        }
                    }
                }
                if enabled {
                    if let Some(proxy_server) = server {
                        entries.push(DetectedProxyEntry {
                            source: "System Proxy".to_string(),
                            value: sanitize_windows_proxy_server(&proxy_server),
                        });
                    }
                }
            }
        }
    }

    entries
}

fn shared_http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            crate::ensure_rustls_provider();
            reqwest::Client::builder()
                .pool_max_idle_per_host(0)
                .redirect(reqwest::redirect::Policy::limited(5))
                .user_agent(concat!("ShellSpan/", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|error| format!("failed to build HTTP client: {error}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn describe_reqwest_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return "request timed out".to_string();
    }
    if error.is_connect() {
        let raw = error.to_string();
        if raw.to_ascii_lowercase().contains("dns")
            || raw.to_ascii_lowercase().contains("lookup")
            || raw.to_ascii_lowercase().contains("resolve")
        {
            return format!("DNS resolution failed ({raw})");
        }
        return format!("connection failed ({raw})");
    }
    error.to_string()
}

async fn fetch_egress_ip(cancel: Option<Arc<CancelSignal>>) -> NetworkEgressIpResult {
    if cancel.as_ref().is_some_and(|signal| signal.is_cancelled()) {
        return NetworkEgressIpResult {
            status: NetworkCheckStatus::Cancelled,
            ip: None,
            latency_ms: None,
            source: None,
            error: Some("cancelled".to_string()),
        };
    }

    let client = match shared_http_client() {
        Ok(c) => c,
        Err(err) => {
            return NetworkEgressIpResult {
                status: NetworkCheckStatus::Failed,
                ip: None,
                latency_ms: None,
                source: None,
                error: Some(err),
            };
        }
    };

    const PROVIDERS: [(&str, &str); 2] = [
        ("api.ipify.org", "https://api.ipify.org?format=text"),
        ("ifconfig.me", "https://ifconfig.me/ip"),
    ];

    let mut last_error = "unable to query public IP".to_string();
    for (name, endpoint) in PROVIDERS {
        if cancel.as_ref().is_some_and(|signal| signal.is_cancelled()) {
            return NetworkEgressIpResult {
                status: NetworkCheckStatus::Cancelled,
                ip: None,
                latency_ms: None,
                source: None,
                error: Some("cancelled".to_string()),
            };
        }

        let started = Instant::now();
        let send_fut = client.get(endpoint).timeout(EGRESS_IP_TIMEOUT).send();
        let response = match cancel.as_deref() {
            Some(signal) => match await_or_cancel(signal, send_fut).await {
                Some(res) => res,
                None => {
                    return NetworkEgressIpResult {
                        status: NetworkCheckStatus::Cancelled,
                        ip: None,
                        latency_ms: None,
                        source: None,
                        error: Some("cancelled".to_string()),
                    };
                }
            },
            None => send_fut.await,
        };
        match response {
            Ok(resp) if resp.status().is_success() => {
                let text_fut = resp.text();
                let body_opt = match cancel.as_deref() {
                    Some(signal) => match await_or_cancel(signal, text_fut).await {
                        Some(res) => res.ok(),
                        None => {
                            return NetworkEgressIpResult {
                                status: NetworkCheckStatus::Cancelled,
                                ip: None,
                                latency_ms: None,
                                source: None,
                                error: Some("cancelled".to_string()),
                            };
                        }
                    },
                    None => text_fut.await.ok(),
                };
                if let Some(body) = body_opt {
                    let candidate = body.trim();
                    if let Ok(ip) = IpAddr::from_str(candidate) {
                        return NetworkEgressIpResult {
                            status: NetworkCheckStatus::Passed,
                            ip: Some(ip.to_string()),
                            latency_ms: Some(started.elapsed().as_millis() as u64),
                            source: Some(name.to_string()),
                            error: None,
                        };
                    }
                    last_error = format!("invalid IP payload from {name}");
                }
            }
            Ok(resp) => {
                last_error = format!("{name} returned HTTP {}", resp.status().as_u16());
            }
            Err(err) => {
                last_error = describe_reqwest_error(&err);
            }
        }
    }

    NetworkEgressIpResult {
        status: NetworkCheckStatus::Failed,
        ip: None,
        latency_ms: None,
        source: None,
        error: Some(last_error),
    }
}

async fn run_dns_probe(
    target: &NormalizedTarget,
    timeout: Duration,
    cancel: &CancelSignal,
) -> (DnsProbeResult, Vec<SocketAddr>) {
    if cancel.is_cancelled() {
        return (
            DnsProbeResult {
                status: NetworkCheckStatus::Cancelled,
                latency_ms: 0,
                ipv4: Vec::new(),
                ipv6: Vec::new(),
                detail: "cancelled".to_string(),
            },
            Vec::new(),
        );
    }

    if target.is_ip_literal {
        let (ipv4, ipv6, addrs) = match target.host.parse::<IpAddr>() {
            Ok(IpAddr::V4(v4)) => (
                vec![v4.to_string()],
                Vec::new(),
                vec![SocketAddr::new(IpAddr::V4(v4), target.port)],
            ),
            Ok(IpAddr::V6(v6)) => (
                Vec::new(),
                vec![v6.to_string()],
                vec![SocketAddr::new(IpAddr::V6(v6), target.port)],
            ),
            Err(_) => (Vec::new(), Vec::new(), Vec::new()),
        };
        return (
            DnsProbeResult {
                status: NetworkCheckStatus::Skipped,
                latency_ms: 0,
                ipv4,
                ipv6,
                detail: format!("{} is an IP literal; DNS lookup skipped", target.host),
            },
            addrs,
        );
    }

    let started = Instant::now();
    let lookup_arg = (target.host.as_str(), target.port);
    let Some(lookup_outcome) = await_or_cancel(
        cancel,
        tokio::time::timeout(timeout, tokio::net::lookup_host(lookup_arg)),
    )
    .await
    else {
        return (
            DnsProbeResult {
                status: NetworkCheckStatus::Cancelled,
                latency_ms: started.elapsed().as_millis() as u64,
                ipv4: Vec::new(),
                ipv6: Vec::new(),
                detail: "cancelled".to_string(),
            },
            Vec::new(),
        );
    };

    match lookup_outcome {
        Ok(Ok(addrs)) => {
            let latency_ms = started.elapsed().as_millis() as u64;
            let mut ipv4 = BTreeSet::new();
            let mut ipv6 = BTreeSet::new();
            let mut seen_addrs = HashSet::new();
            let mut ordered_addrs = Vec::new();
            for addr in addrs {
                if seen_addrs.insert(addr) {
                    ordered_addrs.push(addr);
                }
                match addr.ip() {
                    IpAddr::V4(v4) => {
                        ipv4.insert(v4.to_string());
                    }
                    IpAddr::V6(v6) => {
                        ipv6.insert(v6.to_string());
                    }
                }
            }
            let total = ipv4.len() + ipv6.len();
            if total == 0 {
                (
                    DnsProbeResult {
                        status: NetworkCheckStatus::Failed,
                        latency_ms,
                        ipv4: Vec::new(),
                        ipv6: Vec::new(),
                        detail: "DNS returned no address records".to_string(),
                    },
                    Vec::new(),
                )
            } else {
                (
                    DnsProbeResult {
                        status: NetworkCheckStatus::Passed,
                        latency_ms,
                        ipv4: ipv4.into_iter().collect(),
                        ipv6: ipv6.into_iter().collect(),
                        detail: format!("resolved {total} address record(s)"),
                    },
                    ordered_addrs,
                )
            }
        }
        Ok(Err(err)) => (
            DnsProbeResult {
                status: NetworkCheckStatus::Failed,
                latency_ms: started.elapsed().as_millis() as u64,
                ipv4: Vec::new(),
                ipv6: Vec::new(),
                detail: format!("DNS lookup failed: {err}"),
            },
            Vec::new(),
        ),
        Err(_) => (
            DnsProbeResult {
                status: NetworkCheckStatus::Failed,
                latency_ms: started.elapsed().as_millis() as u64,
                ipv4: Vec::new(),
                ipv6: Vec::new(),
                detail: format!("DNS lookup timed out after {} ms", timeout.as_millis()),
            },
            Vec::new(),
        ),
    }
}

async fn run_tcp_probe(
    target: &NormalizedTarget,
    resolved_addrs: &[SocketAddr],
    timeout: Duration,
    cancel: &CancelSignal,
) -> TcpProbeResult {
    if cancel.is_cancelled() {
        return TcpProbeResult {
            status: NetworkCheckStatus::Cancelled,
            latency_ms: 0,
            endpoint: None,
            detail: "cancelled".to_string(),
        };
    }

    let fallback_endpoint = resolved_addrs.first().map(ToString::to_string);
    let started = Instant::now();
    let connect_outcome = if !resolved_addrs.is_empty() {
        await_or_cancel(
            cancel,
            tokio::time::timeout(timeout, tokio::net::TcpStream::connect(resolved_addrs)),
        )
        .await
    } else {
        await_or_cancel(
            cancel,
            tokio::time::timeout(
                timeout,
                tokio::net::TcpStream::connect((target.host.as_str(), target.port)),
            ),
        )
        .await
    };

    let Some(connect_result) = connect_outcome else {
        return TcpProbeResult {
            status: NetworkCheckStatus::Cancelled,
            latency_ms: started.elapsed().as_millis() as u64,
            endpoint: fallback_endpoint,
            detail: "cancelled".to_string(),
        };
    };

    let latency_ms = started.elapsed().as_millis() as u64;
    match connect_result {
        Ok(Ok(stream)) => {
            let endpoint = stream
                .peer_addr()
                .map(|addr| addr.to_string())
                .unwrap_or_else(|_| format!("{}:{}", target.host, target.port));
            drop(stream);
            TcpProbeResult {
                status: NetworkCheckStatus::Passed,
                latency_ms,
                endpoint: Some(endpoint),
                detail: "TCP handshake succeeded".to_string(),
            }
        }
        Ok(Err(err)) => TcpProbeResult {
            status: NetworkCheckStatus::Failed,
            latency_ms,
            endpoint: fallback_endpoint,
            detail: format!("TCP connect failed: {err}"),
        },
        Err(_) => TcpProbeResult {
            status: NetworkCheckStatus::Failed,
            latency_ms,
            endpoint: fallback_endpoint,
            detail: format!("TCP connect timed out after {} ms", timeout.as_millis()),
        },
    }
}

async fn run_http_probe(
    http_url: &str,
    timeout: Duration,
    cancel: &CancelSignal,
) -> HttpProbeResult {
    let is_tls = http_url.starts_with("https://");
    if cancel.is_cancelled() {
        return HttpProbeResult {
            status: NetworkCheckStatus::Cancelled,
            latency_ms: 0,
            status_code: None,
            is_tls,
            final_url: http_url.to_string(),
            detail: "cancelled".to_string(),
        };
    }

    let client = match shared_http_client() {
        Ok(c) => c,
        Err(err) => {
            return HttpProbeResult {
                status: NetworkCheckStatus::Failed,
                latency_ms: 0,
                status_code: None,
                is_tls,
                final_url: http_url.to_string(),
                detail: err,
            };
        }
    };

    let started = Instant::now();
    let Some(mut response) =
        await_or_cancel(cancel, client.head(http_url).timeout(timeout).send()).await
    else {
        return HttpProbeResult {
            status: NetworkCheckStatus::Cancelled,
            latency_ms: started.elapsed().as_millis() as u64,
            status_code: None,
            is_tls,
            final_url: http_url.to_string(),
            detail: "cancelled".to_string(),
        };
    };
    if let Ok(ref resp) = response {
        if matches!(resp.status().as_u16(), 405 | 501) {
            let Some(fallback) =
                await_or_cancel(cancel, client.get(http_url).timeout(timeout).send()).await
            else {
                return HttpProbeResult {
                    status: NetworkCheckStatus::Cancelled,
                    latency_ms: started.elapsed().as_millis() as u64,
                    status_code: None,
                    is_tls,
                    final_url: http_url.to_string(),
                    detail: "cancelled".to_string(),
                };
            };
            response = fallback;
        }
    }

    let latency_ms = started.elapsed().as_millis() as u64;
    match response {
        Ok(resp) => {
            let code = resp.status().as_u16();
            let final_url = sanitize_url_credentials(resp.url().as_str());
            let final_tls = final_url.starts_with("https://");
            let status = if (200..400).contains(&code) {
                NetworkCheckStatus::Passed
            } else if (400..500).contains(&code) {
                NetworkCheckStatus::Warning
            } else {
                NetworkCheckStatus::Failed
            };
            HttpProbeResult {
                status,
                latency_ms,
                status_code: Some(code),
                is_tls: final_tls,
                final_url,
                detail: format!(
                    "HTTP {code}{}",
                    if final_tls { " · TLS verified" } else { "" }
                ),
            }
        }
        Err(err) => HttpProbeResult {
            status: NetworkCheckStatus::Failed,
            latency_ms,
            status_code: None,
            is_tls,
            final_url: http_url.to_string(),
            detail: describe_reqwest_error(&err),
        },
    }
}

enum SubprocessOutcome {
    Completed {
        success: bool,
        stdout: String,
        stderr: String,
    },
    TimedOut {
        stdout: String,
        stderr: String,
    },
    Cancelled,
    NotFound(String),
    FailedToSpawn(String),
}

fn run_cancellable_command(
    program: &str,
    args: &[String],
    deadline: Duration,
    cancel: &CancelSignal,
) -> SubprocessOutcome {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return SubprocessOutcome::NotFound(program.to_string());
        }
        Err(err) => {
            return SubprocessOutcome::FailedToSpawn(format!("failed to start {program}: {err}"));
        }
    };

    let stdout_handle = child.stdout.take().map(|pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.take(MAX_SUBPROCESS_OUTPUT_BYTES).read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).into_owned()
        })
    });
    let stderr_handle = child.stderr.take().map(|pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.take(MAX_SUBPROCESS_OUTPUT_BYTES).read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).into_owned()
        })
    });

    let started = Instant::now();
    let outcome = loop {
        if cancel.is_cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(Ok(status)),
            Ok(None) => {
                if started.elapsed() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Some(Err(()));
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break Some(Err(()));
            }
        }
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    match outcome {
        None => SubprocessOutcome::Cancelled,
        Some(Ok(status)) => SubprocessOutcome::Completed {
            success: status.success(),
            stdout,
            stderr,
        },
        Some(Err(())) => SubprocessOutcome::TimedOut { stdout, stderr },
    }
}

fn parse_ping_output(stdout: &str, stderr: &str, success: bool) -> PingProbeResult {
    let combined = if stdout.trim().is_empty() {
        stderr
    } else {
        stdout
    };

    let mut transmitted: Option<u32> = None;
    let mut received: Option<u32> = None;
    let mut loss_percent: Option<f64> = None;
    let mut min_ms: Option<f64> = None;
    let mut avg_ms: Option<f64> = None;
    let mut max_ms: Option<f64> = None;
    let mut jitter_ms: Option<f64> = None;
    let mut sample_rtts: Vec<f64> = Vec::new();

    for line in combined.lines() {
        let trimmed = line.trim();

        // Collect per-packet `time=12.3 ms`, `time<1ms`, or Chinese Windows `时间=12ms` / `时间<1ms`
        let lower = trimmed.to_ascii_lowercase();
        let sample_rest = lower
            .find("time=")
            .map(|idx| &trimmed[idx + 5..])
            .or_else(|| lower.find("time<").map(|idx| &trimmed[idx + 5..]))
            .or_else(|| {
                trimmed
                    .find("时间=")
                    .map(|idx| &trimmed[idx + "时间=".len()..])
            })
            .or_else(|| {
                trimmed
                    .find("时间<")
                    .map(|idx| &trimmed[idx + "时间<".len()..])
            });
        if let Some(rest) = sample_rest {
            let num_str: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            if let Ok(val) = num_str.parse::<f64>() {
                sample_rtts.push(val);
            }
        }

        // Unix / macOS packet line:
        // "4 packets transmitted, 4 packets received, 0.0% packet loss"
        // "4 packets transmitted, 4 received, 0% packet loss, time 3005ms"
        if trimmed.contains("transmitted") && trimmed.contains("received") {
            let parts: Vec<&str> = trimmed.split(',').collect();
            if let Some(first) = parts.first() {
                if let Some(n) = first.split_whitespace().next().and_then(|s| s.parse().ok()) {
                    transmitted = Some(n);
                }
            }
            if let Some(second) = parts.get(1) {
                if let Some(n) = second
                    .split_whitespace()
                    .next()
                    .and_then(|s| s.parse().ok())
                {
                    received = Some(n);
                }
            }
            for part in &parts {
                if part.contains('%') {
                    if let Some(pct_token) = part.split_whitespace().find(|t| t.contains('%')) {
                        if let Ok(pct) = pct_token.trim_end_matches('%').parse::<f64>() {
                            loss_percent = Some(pct);
                        }
                    }
                }
            }
        }

        // Windows packet line (English & Simplified Chinese):
        // "Packets: Sent = 4, Received = 4, Lost = 0 (0% loss)"
        // "数据包: 已发送 = 4，已接收 = 4，丢失 = 0 (0% 丢失)，"
        if (trimmed.contains("Sent =") && trimmed.contains("Received ="))
            || (trimmed.contains("已发送 =") && trimmed.contains("已接收 ="))
        {
            for segment in trimmed.split([',', '，']) {
                if let Some(val) = segment
                    .split("Sent =")
                    .nth(1)
                    .or_else(|| segment.split("已发送 =").nth(1))
                {
                    transmitted = val.split_whitespace().next().and_then(|s| s.parse().ok());
                } else if let Some(val) = segment
                    .split("Received =")
                    .nth(1)
                    .or_else(|| segment.split("已接收 =").nth(1))
                {
                    received = val.split_whitespace().next().and_then(|s| s.parse().ok());
                }
            }
            if let Some(open) = trimmed.find('(') {
                if let Some(pct_idx) = trimmed[open..].find('%') {
                    let raw = trimmed[open + 1..open + pct_idx].trim();
                    if let Ok(pct) = raw.parse::<f64>() {
                        loss_percent = Some(pct);
                    }
                }
            }
        }

        // Unix / macOS RTT summary:
        // "round-trip min/avg/max/stddev = 48.200/52.600/58.900/3.800 ms"
        // "rtt min/avg/max/mdev = 48.200/52.600/58.900/3.800 ms"
        if (trimmed.starts_with("round-trip") || trimmed.starts_with("rtt "))
            && trimmed.contains('=')
        {
            if let Some(rhs) = trimmed.split('=').nth(1) {
                let nums_part = rhs.split_whitespace().next().unwrap_or("");
                let nums: Vec<f64> = nums_part
                    .split('/')
                    .filter_map(|s| s.parse::<f64>().ok())
                    .collect();
                if nums.len() >= 3 {
                    min_ms = Some(nums[0]);
                    avg_ms = Some(nums[1]);
                    max_ms = Some(nums[2]);
                    if nums.len() >= 4 {
                        jitter_ms = Some(nums[3]);
                    }
                }
            }
        }

        // Windows RTT summary (English & Simplified Chinese):
        // "Minimum = 10ms, Maximum = 14ms, Average = 12ms"
        // "最短 = 10ms，最长 = 14ms，平均 = 12ms"
        if (trimmed.contains("Minimum =") && trimmed.contains("Maximum ="))
            || (trimmed.contains("最短 =") && trimmed.contains("最长 ="))
        {
            for segment in trimmed.split([',', '，']) {
                if let Some(val) = segment
                    .split("Minimum =")
                    .nth(1)
                    .or_else(|| segment.split("最短 =").nth(1))
                {
                    min_ms = val.trim().trim_end_matches("ms").trim().parse().ok();
                } else if let Some(val) = segment
                    .split("Maximum =")
                    .nth(1)
                    .or_else(|| segment.split("最长 =").nth(1))
                {
                    max_ms = val.trim().trim_end_matches("ms").trim().parse().ok();
                } else if let Some(val) = segment
                    .split("Average =")
                    .nth(1)
                    .or_else(|| segment.split("平均 =").nth(1))
                {
                    avg_ms = val.trim().trim_end_matches("ms").trim().parse().ok();
                }
            }
        }
    }

    if min_ms.is_none() && !sample_rtts.is_empty() {
        let min_v = sample_rtts.iter().copied().fold(f64::INFINITY, f64::min);
        let max_v = sample_rtts
            .iter()
            .copied()
            .fold(f64::NEG_INFINITY, f64::max);
        let avg_v = sample_rtts.iter().sum::<f64>() / sample_rtts.len() as f64;
        let variance = sample_rtts
            .iter()
            .map(|x| {
                let diff = x - avg_v;
                diff * diff
            })
            .sum::<f64>()
            / sample_rtts.len() as f64;
        min_ms = Some(min_v);
        avg_ms = Some(avg_v);
        max_ms = Some(max_v);
        jitter_ms = Some(variance.sqrt());
    }

    let tx = transmitted.unwrap_or(if !sample_rtts.is_empty() {
        PING_COUNT as u32
    } else {
        0
    });
    let rx = received.unwrap_or(sample_rtts.len() as u32);
    let loss = loss_percent.unwrap_or_else(|| {
        if tx == 0 {
            100.0
        } else {
            ((tx.saturating_sub(rx)) as f64 / tx as f64) * 100.0
        }
    });

    let status = if rx == 0 {
        NetworkCheckStatus::Failed
    } else if loss > 0.0 || !success {
        NetworkCheckStatus::Warning
    } else {
        NetworkCheckStatus::Passed
    };

    let detail = if rx > 0 {
        format!("{rx}/{tx} replies received ({loss:.0}% loss)")
    } else {
        combined
            .lines()
            .find(|l| !l.trim().is_empty())
            .map(|l| l.trim().to_string())
            .unwrap_or_else(|| "no ICMP echo replies received".to_string())
    };

    PingProbeResult {
        status,
        transmitted: tx,
        received: rx,
        loss_percent: (loss * 10.0).round() / 10.0,
        min_ms: min_ms.map(|v| (v * 10.0).round() / 10.0),
        avg_ms: avg_ms.map(|v| (v * 10.0).round() / 10.0),
        max_ms: max_ms.map(|v| (v * 10.0).round() / 10.0),
        jitter_ms: jitter_ms.map(|v| (v * 10.0).round() / 10.0),
        detail,
    }
}

async fn run_ping_probe(host: String, cancel: Arc<CancelSignal>) -> PingProbeResult {
    if cancel.is_cancelled() {
        return PingProbeResult {
            status: NetworkCheckStatus::Cancelled,
            transmitted: 0,
            received: 0,
            loss_percent: 100.0,
            min_ms: None,
            avg_ms: None,
            max_ms: None,
            jitter_ms: None,
            detail: "cancelled".to_string(),
        };
    }

    let is_ipv6 = host.parse::<Ipv6Addr>().is_ok();
    let (program, args): (&str, Vec<String>) = {
        #[cfg(target_os = "macos")]
        {
            if is_ipv6 {
                (
                    "ping6",
                    vec![
                        "-n".into(),
                        "-c".into(),
                        PING_COUNT.to_string(),
                        host.clone(),
                    ],
                )
            } else {
                (
                    "ping",
                    vec![
                        "-n".into(),
                        "-c".into(),
                        PING_COUNT.to_string(),
                        "-t".into(),
                        "8".into(),
                        host.clone(),
                    ],
                )
            }
        }
        #[cfg(target_os = "linux")]
        {
            let mut a = Vec::new();
            if is_ipv6 {
                a.push("-6".into());
            }
            a.extend([
                "-n".into(),
                "-c".into(),
                PING_COUNT.to_string(),
                "-W".into(),
                "2".into(),
                host.clone(),
            ]);
            ("ping", a)
        }
        #[cfg(target_os = "windows")]
        {
            let mut a = Vec::new();
            if is_ipv6 {
                a.push("-6".into());
            }
            a.extend([
                "-n".into(),
                PING_COUNT.to_string(),
                "-w".into(),
                "2000".into(),
                host.clone(),
            ]);
            ("ping", a)
        }
    };

    let program_owned = program.to_string();
    let outcome = tokio::task::spawn_blocking(move || {
        run_cancellable_command(&program_owned, &args, PING_DEADLINE, &cancel)
    })
    .await;

    match outcome {
        Ok(SubprocessOutcome::Completed {
            success,
            stdout,
            stderr,
        }) => parse_ping_output(&stdout, &stderr, success),
        Ok(SubprocessOutcome::TimedOut { stdout, stderr }) => {
            let mut parsed = parse_ping_output(&stdout, &stderr, false);
            parsed.status = if parsed.received > 0 {
                NetworkCheckStatus::Warning
            } else {
                NetworkCheckStatus::Failed
            };
            parsed.detail = "ping timed out".to_string();
            parsed
        }
        Ok(SubprocessOutcome::Cancelled) => PingProbeResult {
            status: NetworkCheckStatus::Cancelled,
            transmitted: 0,
            received: 0,
            loss_percent: 100.0,
            min_ms: None,
            avg_ms: None,
            max_ms: None,
            jitter_ms: None,
            detail: "cancelled".to_string(),
        },
        Ok(SubprocessOutcome::NotFound(bin)) => PingProbeResult {
            status: NetworkCheckStatus::Skipped,
            transmitted: 0,
            received: 0,
            loss_percent: 0.0,
            min_ms: None,
            avg_ms: None,
            max_ms: None,
            jitter_ms: None,
            detail: format!("`{bin}` is not available on this system"),
        },
        Ok(SubprocessOutcome::FailedToSpawn(err)) => PingProbeResult {
            status: NetworkCheckStatus::Failed,
            transmitted: 0,
            received: 0,
            loss_percent: 100.0,
            min_ms: None,
            avg_ms: None,
            max_ms: None,
            jitter_ms: None,
            detail: err,
        },
        Err(err) => PingProbeResult {
            status: NetworkCheckStatus::Failed,
            transmitted: 0,
            received: 0,
            loss_percent: 100.0,
            min_ms: None,
            avg_ms: None,
            max_ms: None,
            jitter_ms: None,
            detail: format!("ping task error: {err}"),
        },
    }
}

fn parse_traceroute_output(stdout: &str) -> Vec<TracerouteHop> {
    let mut hops = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let tokens: Vec<&str> = trimmed.split_whitespace().collect();
        let Some(hop_num) = tokens.first().and_then(|s| s.parse::<u8>().ok()) else {
            continue;
        };
        if hop_num == 0 || tokens.len() < 2 {
            continue;
        }

        let mut address: Option<String> = None;
        let mut rtts: Vec<Option<f64>> = Vec::new();

        let mut i = 1;
        while i < tokens.len() {
            let tok = tokens[i];
            if tok == "*" {
                rtts.push(None);
                i += 1;
                continue;
            }
            if tok == "ms" {
                i += 1;
                continue;
            }
            // Windows `<1` followed by `ms`
            if let Some(stripped) = tok.strip_prefix('<') {
                if let Ok(val) = stripped.trim_end_matches("ms").parse::<f64>() {
                    rtts.push(Some(val));
                    i += 1;
                    continue;
                }
            }
            // Numeric RTT followed by `ms` (Unix/Windows) or ending with `ms`
            if let Some(num_str) = tok.strip_suffix("ms") {
                if let Ok(val) = num_str.parse::<f64>() {
                    rtts.push(Some(val));
                    i += 1;
                    continue;
                }
            }
            if tokens.get(i + 1).copied() == Some("ms") {
                if let Ok(val) = tok.parse::<f64>() {
                    rtts.push(Some(val));
                    i += 2;
                    continue;
                }
            }
            // IP address (possibly wrapped in parens)
            let cleaned = tok.trim_matches(|c| c == '(' || c == ')');
            if address.is_none() && cleaned.parse::<IpAddr>().is_ok() {
                address = Some(cleaned.to_string());
            }
            i += 1;
        }

        if address.is_none() && rtts.is_empty() {
            continue;
        }
        let addr_display = address.unwrap_or_else(|| "*".to_string());
        while rtts.len() > 3 {
            rtts.pop();
        }
        hops.push(TracerouteHop {
            hop: hop_num,
            address: addr_display,
            rtts_ms: rtts,
        });
    }
    hops
}

async fn run_traceroute_probe(host: String, cancel: Arc<CancelSignal>) -> TracerouteProbeResult {
    if cancel.is_cancelled() {
        return TracerouteProbeResult {
            status: NetworkCheckStatus::Cancelled,
            latency_ms: 0,
            hops: Vec::new(),
            detail: "cancelled".to_string(),
        };
    }

    let started = Instant::now();
    let is_ipv6 = host.parse::<Ipv6Addr>().is_ok();
    let (program, args): (&str, Vec<String>) = {
        #[cfg(target_os = "macos")]
        {
            let bin = if is_ipv6 { "traceroute6" } else { "traceroute" };
            (
                bin,
                vec![
                    "-n".into(),
                    "-m".into(),
                    TRACEROUTE_MAX_HOPS.to_string(),
                    "-w".into(),
                    "2".into(),
                    "-q".into(),
                    "3".into(),
                    host.clone(),
                ],
            )
        }
        #[cfg(target_os = "linux")]
        {
            let mut a = vec!["-n".into()];
            if is_ipv6 {
                a.push("-6".into());
            }
            a.extend([
                "-m".into(),
                TRACEROUTE_MAX_HOPS.to_string(),
                "-w".into(),
                "2".into(),
                "-q".into(),
                "3".into(),
                host.clone(),
            ]);
            ("traceroute", a)
        }
        #[cfg(target_os = "windows")]
        {
            let mut a = vec!["-d".into()];
            if is_ipv6 {
                a.push("-6".into());
            }
            a.extend([
                "-h".into(),
                TRACEROUTE_MAX_HOPS.to_string(),
                "-w".into(),
                "2000".into(),
                host.clone(),
            ]);
            ("tracert", a)
        }
    };

    let program_owned = program.to_string();
    let outcome = tokio::task::spawn_blocking(move || {
        run_cancellable_command(&program_owned, &args, TRACEROUTE_DEADLINE, &cancel)
    })
    .await;

    let latency_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(SubprocessOutcome::Completed {
            success,
            stdout,
            stderr,
        }) => {
            let hops = parse_traceroute_output(&stdout);
            if hops.is_empty() {
                let err_line = stderr
                    .lines()
                    .chain(stdout.lines())
                    .find(|l| !l.trim().is_empty())
                    .map(|l| l.trim().to_string())
                    .unwrap_or_else(|| "no route hops recorded".to_string());
                TracerouteProbeResult {
                    status: NetworkCheckStatus::Failed,
                    latency_ms,
                    hops,
                    detail: err_line,
                }
            } else {
                let reached = hops.iter().any(|h| h.address != "*");
                TracerouteProbeResult {
                    status: if success && reached {
                        NetworkCheckStatus::Passed
                    } else {
                        NetworkCheckStatus::Warning
                    },
                    latency_ms,
                    detail: format!("captured {} hop(s)", hops.len()),
                    hops,
                }
            }
        }
        Ok(SubprocessOutcome::TimedOut { stdout, .. }) => {
            let hops = parse_traceroute_output(&stdout);
            TracerouteProbeResult {
                status: if hops.is_empty() {
                    NetworkCheckStatus::Failed
                } else {
                    NetworkCheckStatus::Warning
                },
                latency_ms,
                detail: format!(
                    "traceroute timed out after {} s ({} hop(s) captured)",
                    TRACEROUTE_DEADLINE.as_secs(),
                    hops.len()
                ),
                hops,
            }
        }
        Ok(SubprocessOutcome::Cancelled) => TracerouteProbeResult {
            status: NetworkCheckStatus::Cancelled,
            latency_ms,
            hops: Vec::new(),
            detail: "cancelled".to_string(),
        },
        Ok(SubprocessOutcome::NotFound(bin)) => TracerouteProbeResult {
            status: NetworkCheckStatus::Skipped,
            latency_ms,
            hops: Vec::new(),
            detail: format!("`{bin}` is not installed on this system"),
        },
        Ok(SubprocessOutcome::FailedToSpawn(err)) => TracerouteProbeResult {
            status: NetworkCheckStatus::Failed,
            latency_ms,
            hops: Vec::new(),
            detail: err,
        },
        Err(err) => TracerouteProbeResult {
            status: NetworkCheckStatus::Failed,
            latency_ms,
            hops: Vec::new(),
            detail: format!("traceroute task error: {err}"),
        },
    }
}

async fn check_local_dns_self(cancel: &CancelSignal) -> NetworkSelfCheckItem {
    let target = "github.com · cloudflare.com".to_string();
    if cancel.is_cancelled() {
        return NetworkSelfCheckItem {
            id: "local-dns".to_string(),
            category: SelfCheckCategory::LocalDns,
            label: "Local network & DNS".to_string(),
            target,
            status: NetworkCheckStatus::Cancelled,
            latency_ms: None,
            http_status: None,
            detail: "cancelled".to_string(),
        };
    }

    let Some(interfaces_res) = await_or_cancel(
        cancel,
        tokio::task::spawn_blocking(collect_local_interfaces),
    )
    .await
    else {
        return NetworkSelfCheckItem {
            id: "local-dns".to_string(),
            category: SelfCheckCategory::LocalDns,
            label: "Local network & DNS".to_string(),
            target,
            status: NetworkCheckStatus::Cancelled,
            latency_ms: None,
            http_status: None,
            detail: "cancelled".to_string(),
        };
    };
    let interfaces = interfaces_res.unwrap_or_default();

    let started = Instant::now();
    let Some((gh, cf)) = await_or_cancel(cancel, async {
        tokio::join!(
            tokio::time::timeout(
                SELF_CHECK_DNS_TIMEOUT,
                tokio::net::lookup_host(("github.com", 443))
            ),
            tokio::time::timeout(
                SELF_CHECK_DNS_TIMEOUT,
                tokio::net::lookup_host(("cloudflare.com", 443))
            )
        )
    })
    .await
    else {
        return NetworkSelfCheckItem {
            id: "local-dns".to_string(),
            category: SelfCheckCategory::LocalDns,
            label: "Local network & DNS".to_string(),
            target,
            status: NetworkCheckStatus::Cancelled,
            latency_ms: Some(started.elapsed().as_millis() as u64),
            http_status: None,
            detail: "cancelled".to_string(),
        };
    };
    let latency_ms = started.elapsed().as_millis() as u64;

    let gh_ip = gh
        .ok()
        .and_then(|r| r.ok())
        .and_then(|mut it| it.next().map(|s| s.ip().to_string()));
    let cf_ip = cf
        .ok()
        .and_then(|r| r.ok())
        .and_then(|mut it| it.next().map(|s| s.ip().to_string()));

    let resolved: Vec<String> = [gh_ip, cf_ip].into_iter().flatten().collect();
    let (status, detail) = if interfaces.is_empty() && resolved.is_empty() {
        (
            NetworkCheckStatus::Failed,
            "No active non-loopback network interface detected and DNS lookup failed".to_string(),
        )
    } else if resolved.len() == 2 {
        (
            NetworkCheckStatus::Passed,
            format!(
                "{} active interface(s); resolved {}",
                interfaces.len(),
                resolved.join(" / ")
            ),
        )
    } else if resolved.len() == 1 {
        (
            NetworkCheckStatus::Warning,
            format!(
                "{} active interface(s); partial DNS resolution ({})",
                interfaces.len(),
                resolved[0]
            ),
        )
    } else {
        (
            NetworkCheckStatus::Failed,
            format!(
                "{} active interface(s), but DNS resolution failed",
                interfaces.len()
            ),
        )
    };

    NetworkSelfCheckItem {
        id: "local-dns".to_string(),
        category: SelfCheckCategory::LocalDns,
        label: "Local network & DNS".to_string(),
        target,
        status,
        latency_ms: Some(latency_ms),
        http_status: None,
        detail,
    }
}

fn classify_service_http_status(
    code: u16,
    is_tls: bool,
    allow_auth_error_as_reachable: bool,
) -> (NetworkCheckStatus, String) {
    if (200..400).contains(&code) {
        (
            NetworkCheckStatus::Passed,
            format!("HTTP {code}{}", if is_tls { " · TLS verified" } else { "" }),
        )
    } else if allow_auth_error_as_reachable && matches!(code, 400 | 401 | 403 | 404 | 405 | 422) {
        (
            NetworkCheckStatus::Passed,
            format!("HTTP {code} · endpoint reachable (checked without API key)"),
        )
    } else if code >= 500 {
        (
            NetworkCheckStatus::Failed,
            format!("HTTP {code} · server responded with error"),
        )
    } else {
        (
            NetworkCheckStatus::Warning,
            format!("HTTP {code} · server responded with error"),
        )
    }
}

async fn check_service_endpoint(
    id: String,
    category: SelfCheckCategory,
    label: String,
    raw_url: String,
    allow_auth_error_as_reachable: bool,
    cancel: &CancelSignal,
) -> NetworkSelfCheckItem {
    let target = sanitize_url_credentials(&raw_url);
    if cancel.is_cancelled() {
        return NetworkSelfCheckItem {
            id,
            category,
            label,
            target,
            status: NetworkCheckStatus::Cancelled,
            latency_ms: None,
            http_status: None,
            detail: "cancelled".to_string(),
        };
    }

    let parsed = match parse_target(&raw_url, None) {
        Ok(t) => t,
        Err(err) => {
            return NetworkSelfCheckItem {
                id,
                category,
                label,
                target,
                status: NetworkCheckStatus::Failed,
                latency_ms: Some(0),
                http_status: None,
                detail: format!("invalid endpoint URL: {err}"),
            };
        }
    };

    let probe = run_http_probe(&parsed.http_url, SELF_CHECK_HTTP_TIMEOUT, cancel).await;
    let (status, detail) = match probe.status_code {
        Some(code) => {
            classify_service_http_status(code, probe.is_tls, allow_auth_error_as_reachable)
        }
        None => (probe.status, probe.detail),
    };

    NetworkSelfCheckItem {
        id,
        category,
        label,
        target: parsed.http_url,
        status,
        latency_ms: Some(probe.latency_ms),
        http_status: probe.status_code,
        detail,
    }
}

#[tauri::command]
pub(crate) async fn network_get_environment(
    include_egress_ip: bool,
    operation_id: Option<String>,
    registry: State<'_, NetworkDiagnosticsCancellationRegistry>,
) -> Result<NetworkEnvironmentResult, String> {
    let (_guard, cancel_flag) = if let Some(op_id) = operation_id {
        let (guard, flag) = OperationGuard::new(&registry, op_id)?;
        (Some(guard), Some(flag))
    } else {
        (None, None)
    };

    let (interfaces, proxies) =
        tokio::task::spawn_blocking(|| (collect_local_interfaces(), detect_system_proxies()))
            .await
            .map_err(|err| format!("failed to collect local network environment: {err}"))?;

    let egress_ip = if include_egress_ip {
        Some(fetch_egress_ip(cancel_flag).await)
    } else {
        None
    };

    Ok(NetworkEnvironmentResult {
        interfaces,
        proxies,
        egress_ip,
    })
}

#[tauri::command]
pub(crate) async fn network_run_self_check(
    operation_id: String,
    runtime: State<'_, LlmRuntime>,
    registry: State<'_, NetworkDiagnosticsCancellationRegistry>,
) -> Result<NetworkSelfCheckResult, String> {
    let (_guard, cancel_flag) = OperationGuard::new(&registry, operation_id.clone())?;
    let started = Instant::now();
    info!("Starting network self-check operation_id={operation_id}");

    let ai_routes: Vec<(String, String, String)> = runtime
        .routes
        .snapshot()
        .map(|snapshot| {
            snapshot
                .routes
                .iter()
                .map(|route| {
                    (
                        route.id.clone(),
                        route.display_name.clone(),
                        route.base_url.clone(),
                    )
                })
                .collect()
        })
        .unwrap_or_default();

    let dns_fut = check_local_dns_self(&cancel_flag);
    let updater_fut = check_service_endpoint(
        "updater".to_string(),
        SelfCheckCategory::Updater,
        "ShellSpan Update Service".to_string(),
        UPDATER_ENDPOINT.to_string(),
        false,
        &cancel_flag,
    );

    let ai_futs = ai_routes.into_iter().map(|(id, name, base_url)| {
        let flag = Arc::clone(&cancel_flag);
        async move {
            check_service_endpoint(
                format!("ai-route:{id}"),
                SelfCheckCategory::AiRoute,
                name,
                base_url,
                true,
                &flag,
            )
            .await
        }
    });

    let (dns_item, updater_item, ai_items) = tokio::join!(
        dns_fut,
        updater_fut,
        futures_util::future::join_all(ai_futs)
    );

    let mut items = Vec::with_capacity(2 + ai_items.len());
    items.push(dns_item);
    items.push(updater_item);
    items.extend(ai_items);

    let cancelled = cancel_flag.is_cancelled();
    let total_latency_ms = started.elapsed().as_millis() as u64;
    info!(
        "Finished network self-check operation_id={operation_id} items={} cancelled={cancelled}",
        items.len()
    );

    Ok(NetworkSelfCheckResult {
        items,
        cancelled,
        total_latency_ms,
    })
}

#[tauri::command]
pub(crate) async fn network_run_probe(
    request: NetworkProbeRequest,
    registry: State<'_, NetworkDiagnosticsCancellationRegistry>,
) -> Result<NetworkProbeResult, String> {
    let (_guard, cancel_flag) = OperationGuard::new(&registry, request.operation_id.clone())?;
    let normalized = parse_target(&request.target, request.port)?;
    let timeout_ms = request
        .timeout_ms
        .unwrap_or(DEFAULT_PROBE_TIMEOUT_MS)
        .clamp(MIN_PROBE_TIMEOUT_MS, MAX_PROBE_TIMEOUT_MS);
    let timeout = Duration::from_millis(timeout_ms);

    let started = Instant::now();
    info!(
        "Starting network probe operation_id={} host={} port={}",
        request.operation_id, normalized.host, normalized.port
    );

    // Run DNS first if requested so TCP can reuse all resolved addresses in OS preference order
    // without triggering a redundant lookup if DNS already failed.
    let (dns, resolved_addrs) = if request.checks.dns {
        let (dns_res, addrs) = run_dns_probe(&normalized, timeout, &cancel_flag).await;
        (Some(dns_res), addrs)
    } else {
        let literal_addrs = normalized
            .host
            .parse::<IpAddr>()
            .ok()
            .map(|ip| vec![SocketAddr::new(ip, normalized.port)])
            .unwrap_or_default();
        (None, literal_addrs)
    };

    let tcp_fut = async {
        if !request.checks.tcp {
            return None;
        }
        if let Some(dns_res) = dns.as_ref() {
            match dns_res.status {
                NetworkCheckStatus::Cancelled => {
                    return Some(TcpProbeResult {
                        status: NetworkCheckStatus::Cancelled,
                        latency_ms: 0,
                        endpoint: None,
                        detail: "cancelled".to_string(),
                    });
                }
                NetworkCheckStatus::Failed => {
                    return Some(TcpProbeResult {
                        status: NetworkCheckStatus::Failed,
                        latency_ms: 0,
                        endpoint: None,
                        detail: dns_res.detail.clone(),
                    });
                }
                _ => {}
            }
        }
        Some(run_tcp_probe(&normalized, &resolved_addrs, timeout, &cancel_flag).await)
    };
    let ping_fut = async {
        if request.checks.ping {
            Some(run_ping_probe(normalized.host.clone(), Arc::clone(&cancel_flag)).await)
        } else {
            None
        }
    };
    let http_fut = async {
        if request.checks.http {
            Some(run_http_probe(&normalized.http_url, timeout, &cancel_flag).await)
        } else {
            None
        }
    };
    let traceroute_fut = async {
        if request.checks.traceroute {
            Some(run_traceroute_probe(normalized.host.clone(), Arc::clone(&cancel_flag)).await)
        } else {
            None
        }
    };

    let (tcp, ping, http, traceroute) = tokio::join!(tcp_fut, ping_fut, http_fut, traceroute_fut);
    let cancelled = cancel_flag.is_cancelled();
    let total_latency_ms = started.elapsed().as_millis() as u64;

    info!(
        "Finished network probe operation_id={} host={} cancelled={cancelled} elapsed_ms={total_latency_ms}",
        request.operation_id, normalized.host
    );

    Ok(NetworkProbeResult {
        target: normalized.display_target,
        host: normalized.host,
        port: normalized.port,
        http_url: normalized.http_url,
        cancelled,
        total_latency_ms,
        dns,
        tcp,
        ping,
        http,
        traceroute,
    })
}

#[tauri::command]
pub(crate) fn network_cancel_check(
    operation_id: String,
    registry: State<'_, NetworkDiagnosticsCancellationRegistry>,
) -> Result<(), String> {
    info!("Cancelling network diagnostics operation_id={operation_id}");
    registry.cancel(&operation_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_target_handles_domains_urls_and_ips() {
        let domain = parse_target("api.github.com", None).unwrap();
        assert_eq!(domain.host, "api.github.com");
        assert_eq!(domain.port, 443);
        assert_eq!(domain.http_url, "https://api.github.com/");
        assert!(!domain.is_ip_literal);

        let host_port = parse_target("192.168.1.10:22", None).unwrap();
        assert_eq!(host_port.host, "192.168.1.10");
        assert_eq!(host_port.port, 22);
        assert!(host_port.is_ip_literal);

        let with_creds = parse_target("https://alice:secret@example.com:8443/v1", None).unwrap();
        assert_eq!(with_creds.host, "example.com");
        assert_eq!(with_creds.port, 8443);
        assert_eq!(with_creds.http_url, "https://example.com:8443/v1");
        assert!(!with_creds.display_target.contains("secret"));

        let ipv6 = parse_target("[2606:4700:4700::1111]:443", None).unwrap();
        assert_eq!(ipv6.host, "2606:4700:4700::1111");
        assert_eq!(ipv6.port, 443);
        assert_eq!(ipv6.http_url, "https://[2606:4700:4700::1111]/");
        assert!(ipv6.is_ip_literal);
    }

    #[test]
    fn parse_target_rejects_injection_and_invalid_inputs() {
        assert!(parse_target("", None).is_err());
        assert!(parse_target("-c 10 evil.com", None).is_err());
        assert!(parse_target("-evil.com", None).is_err());
        assert!(parse_target("example.com;rm -rf /", None).is_err());
        assert!(parse_target("ftp://example.com", None).is_err());
        assert!(parse_target("example.com", Some(0)).is_err());
    }

    #[test]
    fn sanitize_url_credentials_masks_proxy_secrets() {
        assert_eq!(
            sanitize_url_credentials("http://alice:p@ss@127.0.0.1:7890"),
            "http://***@127.0.0.1:7890/"
        );
        assert_eq!(
            sanitize_url_credentials("http://alice:secret@127.0.0.1:7890"),
            "http://***@127.0.0.1:7890/"
        );
        assert_eq!(
            sanitize_url_credentials("alice:secret@proxy.local:8080"),
            "***@proxy.local:8080"
        );
        assert_eq!(
            sanitize_url_credentials("http://127.0.0.1:7890"),
            "http://127.0.0.1:7890/"
        );
    }

    #[test]
    fn parse_ping_output_supports_macos_linux_and_windows() {
        let macos = "\
PING 1.1.1.1 (1.1.1.1): 56 data bytes
64 bytes from 1.1.1.1: icmp_seq=0 ttl=57 time=14.123 ms
64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=15.456 ms
--- 1.1.1.1 ping statistics ---
4 packets transmitted, 4 packets received, 0.0% packet loss
round-trip min/avg/max/stddev = 14.123/15.200/16.800/0.950 ms
";
        let res = parse_ping_output(macos, "", true);
        assert_eq!(res.status, NetworkCheckStatus::Passed);
        assert_eq!(res.transmitted, 4);
        assert_eq!(res.received, 4);
        assert_eq!(res.loss_percent, 0.0);
        assert_eq!(res.min_ms, Some(14.1));
        assert_eq!(res.avg_ms, Some(15.2));
        assert_eq!(res.max_ms, Some(16.8));
        assert_eq!(res.jitter_ms, Some(1.0));

        let windows = "\
Pinging 1.1.1.1 with 32 bytes of data:
Reply from 1.1.1.1: bytes=32 time=20ms TTL=56
Ping statistics for 1.1.1.1:
    Packets: Sent = 4, Received = 2, Lost = 2 (50% loss),
Approximate round trip times in milli-seconds:
    Minimum = 18ms, Maximum = 35ms, Average = 26ms
";
        let win_res = parse_ping_output(windows, "", false);
        assert_eq!(win_res.status, NetworkCheckStatus::Warning);
        assert_eq!(win_res.transmitted, 4);
        assert_eq!(win_res.received, 2);
        assert_eq!(win_res.loss_percent, 50.0);
        assert_eq!(win_res.min_ms, Some(18.0));
        assert_eq!(win_res.avg_ms, Some(26.0));
        assert_eq!(win_res.max_ms, Some(35.0));

        let windows_zh = "\
正在 Ping 1.1.1.1 具有 32 字节的数据:
来自 1.1.1.1 的回复: 字节=32 时间=14ms TTL=56
来自 1.1.1.1 的回复: 字节=32 时间<1ms TTL=56

1.1.1.1 的 Ping 统计信息:
    数据包: 已发送 = 4，已接收 = 4，丢失 = 0 (0% 丢失)，
往返行程的估计时间(以毫秒为单位):
    最短 = 1ms，最长 = 14ms，平均 = 7ms
";
        let zh_res = parse_ping_output(windows_zh, "", true);
        assert_eq!(zh_res.status, NetworkCheckStatus::Passed);
        assert_eq!(zh_res.transmitted, 4);
        assert_eq!(zh_res.received, 4);
        assert_eq!(zh_res.loss_percent, 0.0);
        assert_eq!(zh_res.min_ms, Some(1.0));
        assert_eq!(zh_res.avg_ms, Some(7.0));
        assert_eq!(zh_res.max_ms, Some(14.0));
    }

    #[test]
    fn parse_traceroute_output_extracts_hops_and_timeouts() {
        let output = "\
traceroute to 1.1.1.1 (1.1.1.1), 15 hops max, 40 byte packets
 1  192.168.1.1  1.234 ms  1.102 ms  1.411 ms
 2  * * *
 3  1.1.1.1  12.4 ms  *  13.1 ms
";
        let hops = parse_traceroute_output(output);
        assert_eq!(hops.len(), 3);
        assert_eq!(hops[0].hop, 1);
        assert_eq!(hops[0].address, "192.168.1.1");
        assert_eq!(hops[0].rtts_ms, vec![Some(1.234), Some(1.102), Some(1.411)]);
        assert_eq!(hops[1].hop, 2);
        assert_eq!(hops[1].address, "*");
        assert_eq!(hops[1].rtts_ms, vec![None, None, None]);
        assert_eq!(hops[2].hop, 3);
        assert_eq!(hops[2].address, "1.1.1.1");
        assert_eq!(hops[2].rtts_ms, vec![Some(12.4), None, Some(13.1)]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn parse_scutil_proxy_output_reads_enabled_proxies() {
        let sample = "\
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}
";
        let entries = parse_scutil_proxy_output(sample);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].source, "System HTTP");
        assert_eq!(entries[0].value, "http://127.0.0.1:7890/");
        assert_eq!(entries[1].source, "System SOCKS");
        assert_eq!(entries[1].value, "socks5://127.0.0.1:7891");
    }

    #[test]
    fn sanitize_windows_proxy_server_masks_multi_protocol_credentials() {
        assert_eq!(
            sanitize_windows_proxy_server(
                "http=alice:secret@127.0.0.1:7890;https=bob:p@ss@127.0.0.1:7891"
            ),
            "http=***@127.0.0.1:7890;https=***@127.0.0.1:7891"
        );
        assert_eq!(
            sanitize_windows_proxy_server("127.0.0.1:7890"),
            "127.0.0.1:7890"
        );
    }

    #[test]
    fn classify_service_http_status_marks_server_errors_as_failed() {
        assert_eq!(
            classify_service_http_status(200, true, false).0,
            NetworkCheckStatus::Passed
        );
        assert_eq!(
            classify_service_http_status(401, true, true).0,
            NetworkCheckStatus::Passed
        );
        assert_eq!(
            classify_service_http_status(404, true, false).0,
            NetworkCheckStatus::Warning
        );
        assert_eq!(
            classify_service_http_status(500, true, true).0,
            NetworkCheckStatus::Failed
        );
        assert_eq!(
            classify_service_http_status(503, true, false).0,
            NetworkCheckStatus::Failed
        );
    }

    #[tokio::test]
    async fn tcp_probe_connects_to_local_listener() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let target = parse_target("127.0.0.1", Some(addr.port())).unwrap();
        let cancel = CancelSignal::new();

        let res = run_tcp_probe(&target, &[addr], Duration::from_secs(2), &cancel).await;
        assert_eq!(res.status, NetworkCheckStatus::Passed);
        assert_eq!(res.endpoint.as_deref(), Some(addr.to_string().as_str()));
    }

    #[tokio::test]
    async fn tcp_probe_falls_back_across_resolved_addresses() {
        let closed_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);

        let live_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let live_addr = live_listener.local_addr().unwrap();
        let target = parse_target("127.0.0.1", Some(live_addr.port())).unwrap();
        let cancel = CancelSignal::new();

        let res = run_tcp_probe(
            &target,
            &[closed_addr, live_addr],
            Duration::from_secs(6),
            &cancel,
        )
        .await;
        assert_eq!(res.status, NetworkCheckStatus::Passed);
        assert_eq!(
            res.endpoint.as_deref(),
            Some(live_addr.to_string().as_str())
        );
    }

    #[tokio::test]
    async fn cancel_signal_aborts_pending_async_future_immediately() {
        let signal = Arc::new(CancelSignal::new());
        let trigger = Arc::clone(&signal);
        let started = Instant::now();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            trigger.cancel();
        });

        let result = await_or_cancel(&signal, tokio::time::sleep(Duration::from_secs(5))).await;
        assert!(result.is_none());
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn filters_loopback_names_and_placeholder_macs() {
        assert!(is_loopback_interface_name("lo"));
        assert!(is_loopback_interface_name("lo0"));
        assert!(!is_loopback_interface_name("en0"));
        assert!(!is_loopback_interface_name("local0"));

        assert!(is_placeholder_mac("00:00:00:00:00:00"));
        assert!(is_placeholder_mac("02:00:00:00:00:00"));
        assert!(!is_placeholder_mac("a4:83:e7:2c:91:08"));

        assert!(is_link_local_ipv6_str("fe80::1"));
        assert!(!is_link_local_ipv6_str("2606:4700:4700::1111"));
    }

    #[test]
    fn cancellation_registry_marks_and_cleans_operations() {
        let registry = NetworkDiagnosticsCancellationRegistry::default();
        let signal = {
            let (_guard, signal) = OperationGuard::new(&registry, "op-123".to_string()).unwrap();
            assert!(!signal.is_cancelled());
            registry.cancel("op-123").unwrap();
            assert!(signal.is_cancelled());
            signal
        };
        assert!(signal.is_cancelled());
        assert!(registry.operations.lock().unwrap().is_empty());
    }

    #[test]
    fn cancellation_registry_duplicate_id_cancels_previous_and_preserves_new_entry() {
        let registry = NetworkDiagnosticsCancellationRegistry::default();
        let (first_guard, first_signal) =
            OperationGuard::new(&registry, "op-dup".to_string()).unwrap();
        let (second_guard, second_signal) =
            OperationGuard::new(&registry, "op-dup".to_string()).unwrap();

        assert!(first_signal.is_cancelled());
        assert!(!second_signal.is_cancelled());

        drop(first_guard);
        registry.cancel("op-dup").unwrap();
        assert!(second_signal.is_cancelled());

        drop(second_guard);
        assert!(registry.operations.lock().unwrap().is_empty());
    }
}
