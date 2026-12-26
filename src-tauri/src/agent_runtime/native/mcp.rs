use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Condvar, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::keychain::{CredentialManager, MCP_CREDENTIAL_SERVICE};
use crate::redaction::{redact_json_value, redact_sensitive_text};

const MAX_CONFIG_BYTES: u64 = 256 * 1024;
const MAX_SERVERS: usize = 16;
const MAX_TOOLS: usize = 256;
const MAX_SCHEMA_BYTES: usize = 128 * 1024;
const MAX_ARGUMENT_BYTES: usize = 64 * 1024;
const MAX_RESULT_BYTES: usize = 256 * 1024;
const MAX_HTTP_URL_BYTES: usize = 2_048;
const MAX_HTTP_HEADERS: usize = 16;
const MAX_HTTP_HEADER_VALUE_BYTES: usize = 1_024;
const MAX_TOOL_DESCRIPTION_CHARS: usize = 240;
const MAX_CATALOG_BYTES: usize = 8 * 1024;
const MAX_POOLED_STDIO_SERVERS: usize = 8;
const MAX_POOLED_HTTP_SESSIONS: usize = 16;
const POOL_IDLE_TTL: Duration = Duration::from_secs(300);
const TIMEOUT: Duration = Duration::from_secs(15);
const WAIT_POLL: Duration = Duration::from_millis(50);

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum McpTransportNative {
    Stdio,
    StreamableHttp,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum McpToolPolicyNative {
    Disabled,
    ReadOnly,
    ExternalWrite,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct McpCredentialReferenceNative {
    pub(super) env: String,
    pub(super) credential_id: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct McpServerConfigNative {
    pub(super) id: String,
    pub(super) transport: McpTransportNative,
    #[serde(default)]
    pub(super) command: String,
    #[serde(default)]
    pub(super) args: Vec<String>,
    #[serde(default)]
    pub(super) cwd: Option<String>,
    #[serde(default)]
    pub(super) url: Option<String>,
    #[serde(default)]
    pub(super) bearer_credential_id: Option<String>,
    #[serde(default)]
    pub(super) headers: HashMap<String, String>,
    enabled: bool,
    #[serde(default)]
    pub(super) credential_refs: Vec<McpCredentialReferenceNative>,
    #[serde(default)]
    tool_policies: HashMap<String, McpToolPolicyNative>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct McpConfigFileNative {
    version: u8,
    servers: Vec<McpServerConfigNative>,
}

#[derive(Debug, Clone)]
struct DiscoveredToolNative {
    name: String,
    description: Option<String>,
    input_schema: Value,
}

#[derive(Debug, Clone)]
struct CachedToolSummaryNative {
    description: Option<String>,
    required_fields: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct McpPoolKey {
    root: PathBuf,
    server_id: String,
    config_digest: String,
    credential_digest: String,
}

struct PooledStdioServer {
    child: Child,
    writer_tx: Option<mpsc::Sender<McpWriteRequest>>,
    writer: Option<JoinHandle<()>>,
    receiver: mpsc::Receiver<Result<String, std::io::Error>>,
    discovered_tools: Vec<DiscoveredToolNative>,
    next_id: u64,
    last_used: Instant,
}

impl PooledStdioServer {
    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

impl Drop for PooledStdioServer {
    fn drop(&mut self) {
        self.writer_tx.take();
        #[cfg(unix)]
        {
            let pgid = self.child.id() as libc::pid_t;
            if pgid > 0 {
                let _ = unsafe { libc::kill(-pgid, libc::SIGKILL) };
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(writer) = self.writer.take() {
            if writer.is_finished() {
                let _ = writer.join();
            }
        }
    }
}

#[derive(Default)]
struct McpStdioPool {
    entries: HashMap<McpPoolKey, PooledStdioServer>,
}

impl McpStdioPool {
    fn evict_expired(&mut self, now: Instant) {
        self.entries.retain(|_, entry| {
            now.saturating_duration_since(entry.last_used) < POOL_IDLE_TTL && entry.is_alive()
        });
    }

    fn take(&mut self, key: &McpPoolKey) -> Option<PooledStdioServer> {
        let now = Instant::now();
        self.evict_expired(now);
        let mut entry = self.entries.remove(key)?;
        if entry.is_alive() {
            Some(entry)
        } else {
            drop(entry);
            None
        }
    }

    fn put(&mut self, key: McpPoolKey, mut server: PooledStdioServer) {
        let now = Instant::now();
        self.evict_expired(now);
        if !server.is_alive() {
            return;
        }
        server.last_used = now;
        if self.entries.len() >= MAX_POOLED_STDIO_SERVERS && !self.entries.contains_key(&key) {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest_key);
            }
        }
        self.entries.insert(key, server);
        notify_stdio_pool_reaper();
    }
}

fn stdio_pool_reaper_signal() -> &'static (Mutex<bool>, Condvar) {
    static SIGNAL: OnceLock<(Mutex<bool>, Condvar)> = OnceLock::new();
    SIGNAL.get_or_init(|| (Mutex::new(false), Condvar::new()))
}

fn ensure_stdio_pool_reaper_started() {
    static STARTED: OnceLock<()> = OnceLock::new();
    STARTED.get_or_init(|| {
        let _ = std::thread::Builder::new()
            .name("mcp-stdio-pool-reaper".to_string())
            .spawn(|| {
                let (lock, condvar) = stdio_pool_reaper_signal();
                loop {
                    let has_entries = shared_stdio_pool()
                        .lock()
                        .map(|pool| !pool.entries.is_empty())
                        .unwrap_or(false);
                    if !has_entries {
                        let Ok(mut pending) = lock.lock() else {
                            break;
                        };
                        while !*pending {
                            let Ok(next) = condvar.wait(pending) else {
                                return;
                            };
                            pending = next;
                        }
                        *pending = false;
                        continue;
                    }
                    let Ok(mut pending) = lock.lock() else {
                        break;
                    };
                    let Ok((next, _)) = condvar.wait_timeout(pending, Duration::from_secs(30))
                    else {
                        break;
                    };
                    pending = next;
                    *pending = false;
                    drop(pending);
                    if let Ok(mut pool) = shared_stdio_pool().lock() {
                        pool.evict_expired(Instant::now());
                    }
                }
            });
    });
}

fn notify_stdio_pool_reaper() {
    ensure_stdio_pool_reaper_started();
    let (lock, condvar) = stdio_pool_reaper_signal();
    if let Ok(mut pending) = lock.lock() {
        *pending = true;
        condvar.notify_one();
    }
}

pub(crate) fn shutdown_pools() {
    if let Ok(mut pool) = shared_stdio_pool().lock() {
        pool.entries.clear();
    }
    if let Ok(mut pool) = shared_http_session_pool().lock() {
        pool.entries.clear();
    }
    if let Ok(mut cache) = shared_discovered_metadata_cache().lock() {
        cache.clear();
    }
}

#[derive(Clone)]
struct CachedHttpSession {
    session_id: Option<String>,
    discovered_tools: Vec<DiscoveredToolNative>,
    next_id: u64,
    last_used: Instant,
}

#[derive(Default)]
struct McpHttpSessionPool {
    entries: HashMap<McpPoolKey, CachedHttpSession>,
}

impl McpHttpSessionPool {
    fn evict_expired(&mut self, now: Instant) {
        self.entries
            .retain(|_, entry| now.saturating_duration_since(entry.last_used) < POOL_IDLE_TTL);
    }

    fn take(&mut self, key: &McpPoolKey) -> Option<CachedHttpSession> {
        self.evict_expired(Instant::now());
        self.entries.remove(key)
    }

    fn put(&mut self, key: McpPoolKey, mut session: CachedHttpSession) {
        let now = Instant::now();
        self.evict_expired(now);
        session.last_used = now;
        if self.entries.len() >= MAX_POOLED_HTTP_SESSIONS && !self.entries.contains_key(&key) {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest_key);
            }
        }
        self.entries.insert(key, session);
    }
}

fn shared_stdio_pool() -> &'static Mutex<McpStdioPool> {
    static POOL: OnceLock<Mutex<McpStdioPool>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(McpStdioPool::default()))
}

fn shared_http_session_pool() -> &'static Mutex<McpHttpSessionPool> {
    static POOL: OnceLock<Mutex<McpHttpSessionPool>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(McpHttpSessionPool::default()))
}

type DiscoveredToolMetadataCache =
    HashMap<(PathBuf, String), HashMap<String, CachedToolSummaryNative>>;

fn shared_discovered_metadata_cache() -> &'static Mutex<DiscoveredToolMetadataCache> {
    static CACHE: OnceLock<Mutex<DiscoveredToolMetadataCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn record_discovered_tool_metadata(
    root: &Path,
    server_id: &str,
    tools: &[DiscoveredToolNative],
    secrets: &[String],
) {
    let mut map = HashMap::with_capacity(tools.len());
    for tool in tools {
        let description = tool.description.as_deref().map(|raw| {
            let redacted = redact_sensitive_text(raw);
            let scrubbed = if secrets.is_empty() {
                redacted
            } else {
                secrets
                    .iter()
                    .fold(redacted, |acc, secret| acc.replace(secret, "[REDACTED]"))
            };
            truncate_chars(&scrubbed, MAX_TOOL_DESCRIPTION_CHARS)
        });
        let required_fields = tool
            .input_schema
            .get("required")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .take(12)
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        map.insert(
            tool.name.clone(),
            CachedToolSummaryNative {
                description,
                required_fields,
            },
        );
    }
    if let Ok(mut cache) = shared_discovered_metadata_cache().lock() {
        if cache.len() >= 64 && !cache.contains_key(&(root.to_path_buf(), server_id.to_string())) {
            cache.clear();
        }
        cache.insert((root.to_path_buf(), server_id.to_string()), map);
    }
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    let mut chars = value.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}

fn shared_http_client() -> Result<&'static reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            crate::ensure_rustls_provider();
            reqwest::blocking::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|error| format!("Failed to initialize MCP HTTP client: {error}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn read_mcp_config_file(workspace_root: &Path) -> Result<(PathBuf, McpConfigFileNative), String> {
    let root = canonical_workspace_root(workspace_root)?;
    let root_str = root
        .to_str()
        .ok_or_else(|| "MCP workspace path is not valid UTF-8".to_string())?;
    let reader = super::scoped_read::LocalScopedReader::open(root_str)
        .map_err(|error| format!("Failed to inspect MCP workspace: {error}"))?;
    let file = reader
        .open_regular_file(".shellspan/mcp.json")
        .map_err(|error| format!("Failed to inspect MCP config: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("Failed to inspect MCP config: {error}"))?;
    if !metadata.is_file() || metadata.len() > MAX_CONFIG_BYTES {
        return Err("MCP config must be a bounded regular file".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Failed to read MCP config: {error}"))?;
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return Err("MCP config exceeded the native bound".into());
    }
    let config: McpConfigFileNative =
        serde_json::from_slice(&bytes).map_err(|error| format!("Invalid MCP config: {error}"))?;
    if config.version != 1 || config.servers.len() > MAX_SERVERS {
        return Err("MCP config has unsupported version or server count".into());
    }
    Ok((root, config))
}

pub(crate) fn has_enabled_mcp_server_native(workspace_root: &Path) -> bool {
    let Ok((_, config)) = read_mcp_config_file(workspace_root) else {
        return false;
    };
    config.servers.iter().any(|server| {
        server.enabled
            && server
                .tool_policies
                .values()
                .any(|policy| !matches!(policy, McpToolPolicyNative::Disabled))
    })
}

/// Read-only MCP catalog summary derived purely from `.shellspan/mcp.json` and
/// any previously approved/discovered tool metadata. Never spawns child
/// processes, never performs network requests, and never reads credentials.
pub(crate) fn summarize_enabled_mcp_servers_native(workspace_root: &Path) -> Option<String> {
    let (root, config) = read_mcp_config_file(workspace_root).ok()?;
    let cached_meta = shared_discovered_metadata_cache()
        .lock()
        .ok()
        .map(|cache| cache.clone())
        .unwrap_or_default();

    let mut servers = Vec::new();
    let mut ids = HashSet::new();
    for server in &config.servers {
        if validate_server_config(&root, server).is_err() || !ids.insert(server.id.as_str()) {
            continue;
        }
        if !server.enabled {
            continue;
        }
        let mut enabled_tools: BTreeMap<&str, McpToolPolicyNative> = BTreeMap::new();
        for (tool_name, policy) in &server.tool_policies {
            if !matches!(policy, McpToolPolicyNative::Disabled) {
                enabled_tools.insert(tool_name.as_str(), *policy);
            }
        }
        if enabled_tools.is_empty() {
            continue;
        }
        let discovered_for_server = cached_meta.get(&(root.clone(), server.id.clone()));
        let tools_json: Vec<Value> = enabled_tools
            .into_iter()
            .map(|(tool_name, policy)| {
                let mut entry = serde_json::Map::new();
                entry.insert("name".into(), Value::String(tool_name.to_string()));
                entry.insert(
                    "policy".into(),
                    Value::String(match policy {
                        McpToolPolicyNative::ReadOnly => "readOnly".into(),
                        McpToolPolicyNative::ExternalWrite => "externalWrite".into(),
                        McpToolPolicyNative::Disabled => "disabled".into(),
                    }),
                );
                if let Some(meta) = discovered_for_server.and_then(|m| m.get(tool_name)) {
                    if let Some(desc) = &meta.description {
                        if !desc.is_empty() {
                            entry.insert("description".into(), Value::String(desc.clone()));
                        }
                    }
                    if !meta.required_fields.is_empty() {
                        entry.insert(
                            "required".into(),
                            Value::Array(
                                meta.required_fields
                                    .iter()
                                    .cloned()
                                    .map(Value::String)
                                    .collect(),
                            ),
                        );
                    }
                }
                Value::Object(entry)
            })
            .collect();
        servers.push(json!({
            "serverId": server.id,
            "transport": match server.transport {
                McpTransportNative::Stdio => "stdio",
                McpTransportNative::StreamableHttp => "streamableHttp",
            },
            "tools": tools_json,
        }));
    }
    if servers.is_empty() {
        return None;
    }
    servers.sort_by(|a, b| a["serverId"].as_str().cmp(&b["serverId"].as_str()));
    let build_catalog = |items: &[Value], is_truncated: bool| {
        if is_truncated {
            json!({
                "schema": "shellspan.mcp-catalog.v1",
                "note": "Configured MCP servers and allowed tools for call_mcp_tool(serverId, toolName, arguments). Tools execute only after native authorization.",
                "servers": items,
                "truncated": true,
            })
        } else {
            json!({
                "schema": "shellspan.mcp-catalog.v1",
                "note": "Configured MCP servers and allowed tools for call_mcp_tool(serverId, toolName, arguments). Tools execute only after native authorization.",
                "servers": items,
            })
        }
    };
    let fits = |items: &[Value]| -> Option<bool> {
        let encoded_len = serde_json::to_vec(&build_catalog(items, true)).ok()?.len();
        Some(encoded_len <= MAX_CATALOG_BYTES)
    };

    let mut included = Vec::with_capacity(servers.len());
    let mut truncated = false;
    for server in servers {
        included.push(server);
        if !fits(&included)? {
            let overflow = included.pop().expect("server just pushed");
            truncated = true;
            // Retain as many tools as fit from the overflowing server so a
            // single large server does not collapse the catalog to `servers: []`.
            if let Some(tools) = overflow.get("tools").and_then(Value::as_array) {
                let mut partial_tools = Vec::new();
                for tool in tools {
                    partial_tools.push(tool.clone());
                    let partial_server = json!({
                        "serverId": overflow["serverId"],
                        "transport": overflow["transport"],
                        "tools": partial_tools,
                        "truncated": true,
                    });
                    included.push(partial_server);
                    let ok = fits(&included)?;
                    included.pop();
                    if !ok {
                        partial_tools.pop();
                        break;
                    }
                }
                if !partial_tools.is_empty() {
                    included.push(json!({
                        "serverId": overflow["serverId"],
                        "transport": overflow["transport"],
                        "tools": partial_tools,
                        "truncated": true,
                    }));
                }
            }
            break;
        }
    }
    serde_json::to_string(&build_catalog(&included, truncated)).ok()
}

pub(super) fn load_mcp_server_native(
    workspace_root: &Path,
    server_id: &str,
) -> Result<(PathBuf, McpServerConfigNative), String> {
    validate_identifier(server_id)?;
    let (root, config) = read_mcp_config_file(workspace_root)?;
    let mut ids = HashSet::new();
    let mut selected = None;
    for server in config.servers {
        validate_server_config(&root, &server)?;
        if !ids.insert(server.id.clone()) {
            return Err("MCP config contains duplicate server ids".into());
        }
        if server.id == server_id {
            selected = Some(server);
        }
    }
    let server = selected.ok_or_else(|| "MCP server is not configured".to_string())?;
    if !server.enabled {
        return Err("MCP server is disabled".into());
    }
    Ok((root, server))
}

pub(super) fn configured_tool_policy_native(
    server: &McpServerConfigNative,
    tool_name: &str,
) -> Result<McpToolPolicyNative, String> {
    validate_identifier(tool_name)?;
    let policy = server
        .tool_policies
        .get(tool_name)
        .copied()
        .unwrap_or(McpToolPolicyNative::Disabled);
    if policy == McpToolPolicyNative::Disabled {
        return Err("MCP tool is not enabled by native policy".into());
    }
    Ok(policy)
}

pub(super) fn execute_mcp_tool_native(
    server: &McpServerConfigNative,
    root: &Path,
    credentials: &CredentialManager,
    tool_name: &str,
    arguments: &Value,
    cancellation: &CancellationToken,
) -> Result<(Value, bool), String> {
    if !arguments.is_object()
        || serde_json::to_vec(arguments)
            .map_err(|error| format!("Failed to encode MCP arguments: {error}"))?
            .len()
            > MAX_ARGUMENT_BYTES
    {
        return Err("MCP arguments must be a bounded object".into());
    }
    let (result, secrets) = match server.transport {
        McpTransportNative::Stdio => discover_and_invoke_stdio_tool(
            server,
            root,
            credentials,
            tool_name,
            arguments,
            cancellation,
            TIMEOUT,
        )?,
        McpTransportNative::StreamableHttp => discover_and_invoke_http_tool(
            server,
            root,
            credentials,
            tool_name,
            arguments,
            cancellation,
            TIMEOUT,
        )?,
    };
    let encoded = serde_json::to_vec(&result)
        .map_err(|error| format!("Failed to encode MCP result: {error}"))?;
    if encoded.len() > MAX_RESULT_BYTES {
        return Ok((
            json!({
                "isError": true,
                "content": [{"type":"text","text":"MCP result exceeded the native bound"}],
            }),
            true,
        ));
    }
    let redacted = redact_json_value(&result);
    let redacted = if secrets.is_empty() {
        redacted
    } else {
        crate::execution::redact_known_json_values(&redacted, &secrets)
    };
    Ok((redacted, false))
}

fn canonical_workspace_root(root: &Path) -> Result<PathBuf, String> {
    let metadata = fs::symlink_metadata(root)
        .map_err(|error| format!("Failed to inspect MCP workspace: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("MCP workspace must be a real directory".into());
    }
    let root = fs::canonicalize(root)
        .map_err(|error| format!("Failed to canonicalize MCP workspace: {error}"))?;
    if root.parent().is_none() {
        return Err("Filesystem roots cannot be MCP workspaces".into());
    }
    Ok(root)
}

fn is_forbidden_mcp_credential_env(name: &str) -> bool {
    name.starts_with("LD_")
        || name.starts_with("DYLD_")
        || matches!(
            name,
            "PATH"
                | "BASH_ENV"
                | "ENV"
                | "IFS"
                | "CDPATH"
                | "SHELLOPTS"
                | "PS4"
                | "NODE_OPTIONS"
                | "PYTHONPATH"
                | "PYTHONSTARTUP"
                | "PYTHONHOME"
                | "RUBYOPT"
                | "RUBYLIB"
                | "PERL5OPT"
                | "PERL5LIB"
                | "GCONV_PATH"
                | "GETCONF_DIR"
                | "HOSTALIASES"
                | "LOCALDOMAIN"
                | "RES_OPTIONS"
                | "TMPDIR"
                | "HOME"
                | "SHELL"
                | "ZDOTDIR"
                | "JAVA_TOOL_OPTIONS"
                | "_JAVA_OPTIONS"
                | "OPENSSL_CONF"
        )
}

fn is_forbidden_http_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "authorization"
            | "proxy-authorization"
            | "cookie"
            | "host"
            | "content-length"
            | "transfer-encoding"
            | "connection"
            | "mcp-session-id"
    )
}

fn validate_streamable_http_url(raw: &str) -> Result<reqwest::Url, String> {
    if raw.trim().is_empty() || raw.len() > MAX_HTTP_URL_BYTES || raw.chars().any(char::is_control)
    {
        return Err("MCP HTTP server URL is outside native bounds".into());
    }
    let parsed = reqwest::Url::parse(raw)
        .map_err(|error| format!("MCP HTTP server URL is invalid: {error}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("MCP HTTP server URL must not embed credentials".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "MCP HTTP server URL has no host".to_string())?;
    let is_loopback = host.eq_ignore_ascii_case("localhost")
        || host
            .trim_matches(|c| c == '[' || c == ']')
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_loopback => Ok(parsed),
        _ => Err("MCP HTTP server URL must use https or a loopback http endpoint".into()),
    }
}

fn validate_server_config(root: &Path, server: &McpServerConfigNative) -> Result<(), String> {
    validate_identifier(&server.id)?;
    match server.transport {
        McpTransportNative::Stdio => {
            if server.url.is_some()
                || server.bearer_credential_id.is_some()
                || !server.headers.is_empty()
            {
                return Err("MCP stdio server cannot define HTTP transport fields".into());
            }
            if server.command.trim().is_empty()
                || server.command.len() > 1_024
                || server.command.contains(['\0', '\r', '\n'])
                || server.args.len() > 64
                || server
                    .args
                    .iter()
                    .any(|argument| argument.len() > 4_096 || argument.contains(['\0', '\r', '\n']))
            {
                return Err("MCP stdio server command is outside native bounds".into());
            }
            if let Some(cwd) = &server.cwd {
                let canonical = fs::canonicalize(root.join(cwd))
                    .map_err(|error| format!("Failed to canonicalize MCP cwd: {error}"))?;
                if !canonical.starts_with(root) || !canonical.is_dir() {
                    return Err("MCP cwd escaped the frozen workspace".into());
                }
            }
            let mut envs = HashSet::new();
            for reference in &server.credential_refs {
                if reference.env.is_empty()
                    || reference.env.len() > 128
                    || !reference.env.bytes().all(|byte| {
                        byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_'
                    })
                    || is_forbidden_mcp_credential_env(&reference.env)
                    || !envs.insert(&reference.env)
                {
                    return Err("MCP credential environment binding is invalid".into());
                }
                validate_identifier(&reference.credential_id)?;
            }
        }
        McpTransportNative::StreamableHttp => {
            if !server.command.trim().is_empty()
                || !server.args.is_empty()
                || server.cwd.is_some()
                || !server.credential_refs.is_empty()
            {
                return Err(
                    "MCP streamableHttp server cannot define stdio transport fields".into(),
                );
            }
            let url = server
                .url
                .as_deref()
                .ok_or_else(|| "MCP streamableHttp server requires a url".to_string())?;
            validate_streamable_http_url(url)?;
            if let Some(credential_id) = &server.bearer_credential_id {
                validate_identifier(credential_id)?;
            }
            if server.headers.len() > MAX_HTTP_HEADERS {
                return Err("MCP streamableHttp server has too many custom headers".into());
            }
            for (name, value) in &server.headers {
                if name.is_empty()
                    || name.len() > 128
                    || reqwest::header::HeaderName::from_bytes(name.as_bytes()).is_err()
                    || is_forbidden_http_header(name)
                    || value.len() > MAX_HTTP_HEADER_VALUE_BYTES
                    || value.chars().any(char::is_control)
                {
                    return Err("MCP streamableHttp header configuration is invalid".into());
                }
            }
        }
    }
    for tool_name in server.tool_policies.keys() {
        validate_identifier(tool_name)?;
    }
    Ok(())
}

fn parse_discovered_tools(result: &Value) -> Result<Vec<DiscoveredToolNative>, String> {
    let tools = result
        .get("tools")
        .and_then(Value::as_array)
        .ok_or_else(|| "MCP tools/list response has no tools array".to_string())?;
    if tools.len() > MAX_TOOLS {
        return Err("MCP server advertised too many tools".into());
    }
    let mut names = HashSet::new();
    tools
        .iter()
        .map(|value| {
            let object = value
                .as_object()
                .ok_or_else(|| "MCP tool descriptor is not an object".to_string())?;
            let name = object
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| "MCP tool descriptor has no name".to_string())?;
            validate_identifier(name)?;
            if !names.insert(name.to_string()) {
                return Err("MCP server advertised duplicate tool names".into());
            }
            let description = object
                .get("description")
                .and_then(Value::as_str)
                .map(|raw| truncate_chars(raw.trim(), MAX_TOOL_DESCRIPTION_CHARS))
                .filter(|desc| !desc.is_empty());
            let schema = object
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| json!({"type":"object"}));
            if !schema.is_object()
                || serde_json::to_vec(&schema)
                    .map_err(|error| format!("Failed to encode MCP schema: {error}"))?
                    .len()
                    > MAX_SCHEMA_BYTES
            {
                return Err("MCP tool schema is invalid or too large".into());
            }
            Ok(DiscoveredToolNative {
                name: name.to_string(),
                description,
                input_schema: schema,
            })
        })
        .collect()
}

fn hex_digest(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn config_fingerprint(config: &McpServerConfigNative) -> String {
    let mut hasher = Sha256::new();
    hasher.update(config.id.as_bytes());
    hasher.update(b"\0");
    hasher.update(match config.transport {
        McpTransportNative::Stdio => b"stdio".as_slice(),
        McpTransportNative::StreamableHttp => b"streamableHttp".as_slice(),
    });
    hasher.update(b"\0");
    hasher.update(config.command.as_bytes());
    hasher.update(b"\0");
    for arg in &config.args {
        hasher.update(arg.as_bytes());
        hasher.update(b"\0");
    }
    if let Some(cwd) = &config.cwd {
        hasher.update(cwd.as_bytes());
    }
    hasher.update(b"\0");
    if let Some(url) = &config.url {
        hasher.update(url.as_bytes());
    }
    hasher.update(b"\0");
    if let Some(cred) = &config.bearer_credential_id {
        hasher.update(cred.as_bytes());
    }
    hasher.update(b"\0");
    let mut sorted_headers: Vec<_> = config.headers.iter().collect();
    sorted_headers.sort_by(|a, b| a.0.cmp(b.0));
    for (k, v) in sorted_headers {
        hasher.update(k.as_bytes());
        hasher.update(b"=");
        hasher.update(v.as_bytes());
        hasher.update(b"\0");
    }
    for reference in &config.credential_refs {
        hasher.update(reference.env.as_bytes());
        hasher.update(b"=");
        hasher.update(reference.credential_id.as_bytes());
        hasher.update(b"\0");
    }
    hex_digest(&hasher.finalize())
}

fn credential_fingerprint(secrets: &[String]) -> String {
    let mut hasher = Sha256::new();
    for secret in secrets {
        hasher.update(secret.as_bytes());
        hasher.update(b"\0");
    }
    hex_digest(&hasher.finalize())
}

fn build_stdio_server_command(
    config: &McpServerConfigNative,
    root: &Path,
    resolved_env_creds: &[(String, String)],
) -> Result<Command, String> {
    let mut command = Command::new(resolve_executable(config, root)?);
    command
        .args(&config.args)
        .current_dir(resolve_cwd(config, root)?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    super::configure_background_windows_command(&mut command);
    command
        .env_clear()
        .envs(mcp_child_environment(std::env::vars_os()));
    for (env, value) in resolved_env_creds {
        command.env(env, value);
    }
    Ok(command)
}

fn spawn_and_initialize_stdio_server(
    config: &McpServerConfigNative,
    root: &Path,
    resolved_env_creds: &[(String, String)],
    deadline: Instant,
    cancellation: &CancellationToken,
) -> Result<PooledStdioServer, String> {
    let mut command = build_stdio_server_command(config, root, resolved_env_creds)?;
    let mut child = command
        .spawn()
        .map_err(|error| format!("Failed to start MCP stdio server: {error}"))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "MCP server stdin is unavailable".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "MCP server stdout is unavailable".to_string())?;
    let (writer_tx, writer_rx) = mpsc::channel::<(Vec<u8>, mpsc::SyncSender<Result<(), String>>)>();
    let writer = std::thread::spawn(move || {
        let mut stdin = stdin;
        for (bytes, reply) in writer_rx {
            let outcome = stdin
                .write_all(&bytes)
                .and_then(|()| stdin.flush())
                .map_err(|error| format!("Failed to write MCP stdio request: {error}"));
            let failed = outcome.is_err();
            let _ = reply.send(outcome);
            if failed {
                break;
            }
        }
    });
    let (sender, receiver) = mpsc::sync_channel(64);
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            let mut buffer = Vec::new();
            let result = match (&mut reader)
                .take((MAX_RESULT_BYTES + 1) as u64)
                .read_until(b'\n', &mut buffer)
            {
                Ok(0) => break,
                Ok(_) if buffer.len() > MAX_RESULT_BYTES => Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "MCP server response exceeded the native size limit",
                )),
                Ok(_) => {
                    if buffer.ends_with(b"\n") {
                        buffer.pop();
                        if buffer.ends_with(b"\r") {
                            buffer.pop();
                        }
                    }
                    String::from_utf8(buffer).map_err(|_| {
                        std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "MCP server emitted invalid UTF-8",
                        )
                    })
                }
                Err(error) => Err(error),
            };
            let failed = result.is_err();
            if sender.send(result).is_err() || failed {
                break;
            }
        }
    });
    let mut pooled = PooledStdioServer {
        child,
        writer_tx: Some(writer_tx),
        writer: Some(writer),
        receiver,
        discovered_tools: Vec::new(),
        next_id: 3,
        last_used: Instant::now(),
    };
    let tx = pooled
        .writer_tx
        .as_ref()
        .ok_or_else(|| "MCP stdio writer is unavailable".to_string())?;
    send_json(
        tx,
        &json!({
            "jsonrpc":"2.0", "id":1, "method":"initialize",
            "params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"ShellSpan","version":"2.1.0"}}
        }),
        deadline,
        cancellation,
    )?;
    wait_for_response(&pooled.receiver, 1, deadline, cancellation)?;
    send_json(
        tx,
        &json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}),
        deadline,
        cancellation,
    )?;
    send_json(
        tx,
        &json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
        deadline,
        cancellation,
    )?;
    let discovered = wait_for_response(&pooled.receiver, 2, deadline, cancellation)?;
    pooled.discovered_tools = parse_discovered_tools(&discovered)?;
    Ok(pooled)
}

fn discover_and_invoke_stdio_tool(
    config: &McpServerConfigNative,
    root: &Path,
    credentials: &CredentialManager,
    tool_name: &str,
    arguments: &Value,
    cancellation: &CancellationToken,
    timeout: Duration,
) -> Result<(Value, Vec<String>), String> {
    if cancellation.is_cancelled() {
        return Err("MCP stdio request cancelled".into());
    }
    let mut resolved_env_creds = Vec::with_capacity(config.credential_refs.len());
    let mut secrets = Vec::with_capacity(config.credential_refs.len());
    for reference in &config.credential_refs {
        let value = credentials
            .get_credential(MCP_CREDENTIAL_SERVICE, &reference.credential_id)?
            .ok_or_else(|| "MCP native credential reference could not be resolved".to_string())?;
        if !value.is_empty() {
            secrets.push(value.clone());
        }
        resolved_env_creds.push((reference.env.clone(), value));
    }

    let pool_key = McpPoolKey {
        root: root.to_path_buf(),
        server_id: config.id.clone(),
        config_digest: config_fingerprint(config),
        credential_digest: credential_fingerprint(&secrets),
    };
    let deadline = Instant::now() + timeout;

    let mut pooled_entry = shared_stdio_pool()
        .lock()
        .ok()
        .and_then(|mut pool| pool.take(&pool_key));
    let mut reused = pooled_entry.is_some();

    let invoke_once = |server: &mut PooledStdioServer| -> Result<Value, String> {
        let tool = server
            .discovered_tools
            .iter()
            .find(|tool| tool.name == tool_name)
            .ok_or_else(|| "MCP server did not advertise the approved tool".to_string())?;
        validate_json_shape_with_cancellation(arguments, &tool.input_schema, cancellation)?;
        let call_id = server.next_id;
        server.next_id = server.next_id.saturating_add(1);
        let tx = server
            .writer_tx
            .as_ref()
            .ok_or_else(|| "MCP stdio writer is unavailable".to_string())?;
        send_json(
            tx,
            &json!({"jsonrpc":"2.0","id":call_id,"method":"tools/call","params":{"name":tool_name,"arguments":arguments}}),
            deadline,
            cancellation,
        )?;
        wait_for_response(&server.receiver, call_id, deadline, cancellation)
    };

    let (server, outcome) = loop {
        let mut server = match pooled_entry.take() {
            Some(existing) => existing,
            None => spawn_and_initialize_stdio_server(
                config,
                root,
                &resolved_env_creds,
                deadline,
                cancellation,
            )?,
        };
        record_discovered_tool_metadata(root, &config.id, &server.discovered_tools, &secrets);
        match invoke_once(&mut server) {
            Ok(value) => break (server, Ok(value)),
            Err(error)
                if reused
                    && !cancellation.is_cancelled()
                    && !error.contains("timed out")
                    && !error.contains("did not advertise")
                    && !error.contains("MCP argument")
                    && !error.contains("MCP server returned an error") =>
            {
                // Pooled child likely died between calls; drop it and respawn once.
                drop(server);
                reused = false;
                continue;
            }
            Err(error) => break (server, Err(error)),
        }
    };

    match outcome {
        Ok(value) => {
            if !cancellation.is_cancelled() {
                if let Ok(mut pool) = shared_stdio_pool().lock() {
                    pool.put(pool_key, server);
                }
            }
            Ok((value, secrets))
        }
        Err(error) => {
            drop(server);
            Err(error)
        }
    }
}

fn post_http_jsonrpc(
    client: &reqwest::blocking::Client,
    url: &reqwest::Url,
    headers: &HashMap<String, String>,
    bearer: Option<&str>,
    session_id: Option<&str>,
    allow_expired_session_404: bool,
    payload: &Value,
    expected_id: Option<u64>,
    deadline: Instant,
    cancellation: &CancellationToken,
) -> Result<(Option<Value>, Option<String>, reqwest::StatusCode), String> {
    if cancellation.is_cancelled() {
        return Err("MCP HTTP request cancelled".into());
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("MCP HTTP request timed out".into());
    }
    let encoded = serde_json::to_vec(payload)
        .map_err(|error| format!("Failed to encode MCP HTTP request: {error}"))?;
    if encoded.len() > MAX_ARGUMENT_BYTES {
        return Err("MCP HTTP request exceeded the native bound".into());
    }
    let mut request = client
        .post(url.clone())
        .timeout(remaining)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(
            reqwest::header::ACCEPT,
            "application/json, text/event-stream",
        )
        .body(encoded);
    if let Some(token) = bearer {
        request = request.header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"));
    }
    if let Some(sid) = session_id {
        request = request.header("Mcp-Session-Id", sid);
    }
    for (name, value) in headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let response = request.send().map_err(|error| {
        format!(
            "MCP HTTP request failed: {}",
            redact_sensitive_text(&error.to_string())
        )
    })?;
    let status = response.status();
    let returned_session_id = response
        .headers()
        .get("mcp-session-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|sid| !sid.is_empty() && sid.len() <= 256 && !sid.chars().any(char::is_control))
        .map(str::to_string);
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if allow_expired_session_404 && status == reqwest::StatusCode::NOT_FOUND && session_id.is_some()
    {
        return Ok((None, None, status));
    }
    if !status.is_success() {
        return Err(format!(
            "MCP HTTP server returned status {}",
            status.as_u16()
        ));
    }
    if expected_id.is_none()
        || status == reqwest::StatusCode::NO_CONTENT
        || status == reqwest::StatusCode::ACCEPTED
    {
        return Ok((None, returned_session_id, status));
    }
    let mut body = Vec::new();
    response
        .take((MAX_RESULT_BYTES + 1) as u64)
        .read_to_end(&mut body)
        .map_err(|error| format!("Failed to read MCP HTTP response: {error}"))?;
    if body.len() > MAX_RESULT_BYTES {
        return Err("MCP HTTP response exceeded the native size limit".into());
    }
    let id = expected_id.expect("checked Some");
    let value = if content_type.contains("text/event-stream") {
        parse_sse_jsonrpc_response(&body, id)?
    } else {
        parse_direct_jsonrpc_response(&body, id)?
    };
    Ok((Some(value), returned_session_id, status))
}

fn parse_direct_jsonrpc_response(body: &[u8], expected_id: u64) -> Result<Value, String> {
    let parsed: Value = serde_json::from_slice(body)
        .map_err(|error| format!("Invalid MCP HTTP JSON response: {error}"))?;
    let candidate = match parsed {
        Value::Array(items) => items
            .into_iter()
            .find(|item| item.get("id").and_then(Value::as_u64) == Some(expected_id))
            .ok_or_else(|| "MCP HTTP batch response did not contain matching id".to_string())?,
        other => other,
    };
    extract_jsonrpc_result(&candidate, expected_id)
}

fn parse_sse_jsonrpc_response(body: &[u8], expected_id: u64) -> Result<Value, String> {
    let text = std::str::from_utf8(body)
        .map_err(|_| "MCP HTTP SSE response contained invalid UTF-8".to_string())?;
    let mut event_data = Vec::new();
    for raw_line in text.lines().chain(std::iter::once("")) {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            if !event_data.is_empty() {
                let payload = event_data.join("\n");
                event_data.clear();
                if let Ok(parsed) = serde_json::from_str::<Value>(&payload) {
                    if parsed.get("id").and_then(Value::as_u64) == Some(expected_id) {
                        return extract_jsonrpc_result(&parsed, expected_id);
                    }
                }
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            event_data.push(rest.strip_prefix(' ').unwrap_or(rest));
        }
    }
    Err("MCP HTTP SSE stream did not yield a matching JSON-RPC response".into())
}

fn extract_jsonrpc_result(value: &Value, expected_id: u64) -> Result<Value, String> {
    if value.get("id").and_then(Value::as_u64) != Some(expected_id) {
        return Err("MCP HTTP response id did not match request".into());
    }
    if let Some(error) = value.get("error") {
        return Err(format!(
            "MCP server returned an error: {}",
            redact_sensitive_text(&error.to_string())
        ));
    }
    value
        .get("result")
        .cloned()
        .ok_or_else(|| "MCP response has no result".to_string())
}

fn initialize_http_session(
    client: &reqwest::blocking::Client,
    url: &reqwest::Url,
    config: &McpServerConfigNative,
    bearer: Option<&str>,
    deadline: Instant,
    cancellation: &CancellationToken,
) -> Result<CachedHttpSession, String> {
    let (_, sid, _) = post_http_jsonrpc(
        client,
        url,
        &config.headers,
        bearer,
        None,
        false,
        &json!({
            "jsonrpc":"2.0", "id":1, "method":"initialize",
            "params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"ShellSpan","version":"2.1.0"}}
        }),
        Some(1),
        deadline,
        cancellation,
    )?;
    let _ = post_http_jsonrpc(
        client,
        url,
        &config.headers,
        bearer,
        sid.as_deref(),
        false,
        &json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}),
        None,
        deadline,
        cancellation,
    )?;
    let (discovered, sid_after_list, _) = post_http_jsonrpc(
        client,
        url,
        &config.headers,
        bearer,
        sid.as_deref(),
        false,
        &json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
        Some(2),
        deadline,
        cancellation,
    )?;
    let discovered =
        discovered.ok_or_else(|| "MCP HTTP tools/list returned empty body".to_string())?;
    let tools = parse_discovered_tools(&discovered)?;
    Ok(CachedHttpSession {
        session_id: sid_after_list.or(sid),
        discovered_tools: tools,
        next_id: 3,
        last_used: Instant::now(),
    })
}

fn discover_and_invoke_http_tool(
    config: &McpServerConfigNative,
    root: &Path,
    credentials: &CredentialManager,
    tool_name: &str,
    arguments: &Value,
    cancellation: &CancellationToken,
    timeout: Duration,
) -> Result<(Value, Vec<String>), String> {
    if cancellation.is_cancelled() {
        return Err("MCP HTTP request cancelled".into());
    }
    let url = validate_streamable_http_url(
        config
            .url
            .as_deref()
            .ok_or_else(|| "MCP streamableHttp server requires a url".to_string())?,
    )?;
    let mut secrets = Vec::new();
    let bearer = match &config.bearer_credential_id {
        Some(credential_id) => {
            let value = credentials
                .get_credential(MCP_CREDENTIAL_SERVICE, credential_id)?
                .ok_or_else(|| {
                    "MCP native bearer credential reference could not be resolved".to_string()
                })?;
            if !value.is_empty() {
                secrets.push(value.clone());
            }
            Some(value)
        }
        None => None,
    };
    let client = shared_http_client()?;
    let pool_key = McpPoolKey {
        root: root.to_path_buf(),
        server_id: config.id.clone(),
        config_digest: config_fingerprint(config),
        credential_digest: credential_fingerprint(&secrets),
    };
    let deadline = Instant::now() + timeout;

    let mut session = shared_http_session_pool()
        .lock()
        .ok()
        .and_then(|mut pool| pool.take(&pool_key));
    let mut reused = session.is_some();

    let (session, value) = loop {
        let mut active = match session.take() {
            Some(existing) => existing,
            None => initialize_http_session(
                client,
                &url,
                config,
                bearer.as_deref(),
                deadline,
                cancellation,
            )?,
        };
        record_discovered_tool_metadata(root, &config.id, &active.discovered_tools, &secrets);
        let tool = active
            .discovered_tools
            .iter()
            .find(|tool| tool.name == tool_name)
            .ok_or_else(|| "MCP server did not advertise the approved tool".to_string())?;
        validate_json_shape_with_cancellation(arguments, &tool.input_schema, cancellation)?;
        let call_id = active.next_id;
        active.next_id = active.next_id.saturating_add(1);
        let (response, new_sid, status) = post_http_jsonrpc(
            client,
            &url,
            &config.headers,
            bearer.as_deref(),
            active.session_id.as_deref(),
            reused,
            &json!({"jsonrpc":"2.0","id":call_id,"method":"tools/call","params":{"name":tool_name,"arguments":arguments}}),
            Some(call_id),
            deadline,
            cancellation,
        )?;
        if status == reqwest::StatusCode::NOT_FOUND && reused {
            // Remote Streamable HTTP session expired; re-initialize once.
            reused = false;
            continue;
        }
        if let Some(updated_sid) = new_sid {
            active.session_id = Some(updated_sid);
        }
        let value =
            response.ok_or_else(|| "MCP HTTP tools/call returned empty response".to_string())?;
        break (active, value);
    };

    if !cancellation.is_cancelled() {
        if let Ok(mut pool) = shared_http_session_pool().lock() {
            pool.put(pool_key, session);
        }
    }
    Ok((value, secrets))
}

fn mcp_child_environment(
    inherited: impl IntoIterator<Item = (OsString, OsString)>,
) -> Vec<(OsString, OsString)> {
    inherited
        .into_iter()
        .filter(|(name, _)| is_mcp_runtime_environment_name(name))
        .collect()
}

fn is_mcp_runtime_environment_name(name: &OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    let name = name.to_ascii_uppercase();
    matches!(
        name.as_str(),
        "PATH"
            | "HOME"
            | "USER"
            | "LOGNAME"
            | "SHELL"
            | "TMPDIR"
            | "TMP"
            | "TEMP"
            | "LANG"
            | "LC_ALL"
            | "LC_CTYPE"
            | "LC_MESSAGES"
            | "LC_COLLATE"
            | "LC_NUMERIC"
            | "LC_TIME"
            | "LC_MONETARY"
            | "LC_PAPER"
            | "LC_NAME"
            | "LC_ADDRESS"
            | "LC_TELEPHONE"
            | "LC_MEASUREMENT"
            | "LC_IDENTIFICATION"
            | "TZ"
            | "XDG_CACHE_HOME"
            | "XDG_CONFIG_HOME"
            | "XDG_DATA_HOME"
            | "SYSTEMROOT"
            | "WINDIR"
            | "COMSPEC"
            | "PATHEXT"
            | "USERPROFILE"
            | "HOMEDRIVE"
            | "HOMEPATH"
            | "APPDATA"
            | "LOCALAPPDATA"
            | "PROGRAMDATA"
            | "PROGRAMFILES"
            | "PROGRAMFILES(X86)"
    )
}

type McpWriteRequest = (Vec<u8>, mpsc::SyncSender<Result<(), String>>);

fn send_json(
    writer: &mpsc::Sender<McpWriteRequest>,
    value: &Value,
    deadline: Instant,
    cancellation: &CancellationToken,
) -> Result<(), String> {
    let mut encoded = serde_json::to_vec(value)
        .map_err(|error| format!("Failed to encode MCP request: {error}"))?;
    if encoded.len() > MAX_ARGUMENT_BYTES {
        return Err("MCP request exceeded the native bound".into());
    }
    encoded.push(b'\n');
    let (reply_tx, reply_rx) = mpsc::sync_channel(1);
    writer
        .send((encoded, reply_tx))
        .map_err(|_| "MCP stdio writer is unavailable".to_string())?;
    loop {
        if cancellation.is_cancelled() {
            return Err("MCP stdio request cancelled".into());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("MCP stdio request timed out".into());
        }
        match reply_rx.recv_timeout(remaining.min(WAIT_POLL)) {
            Ok(result) => return result,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err("MCP stdio writer stopped before completing the request".into())
            }
        }
    }
}

fn wait_for_response(
    receiver: &mpsc::Receiver<Result<String, std::io::Error>>,
    id: u64,
    deadline: Instant,
    cancellation: &CancellationToken,
) -> Result<Value, String> {
    loop {
        if cancellation.is_cancelled() {
            return Err("MCP stdio request cancelled".into());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("MCP stdio request timed out".into());
        }
        let line = match receiver.recv_timeout(remaining.min(WAIT_POLL)) {
            Ok(line) => {
                line.map_err(|error| format!("Failed to read MCP stdio response: {error}"))?
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err("MCP stdio server closed before responding".into())
            }
        };
        if line.len() > MAX_RESULT_BYTES {
            return Err("MCP stdio response line exceeded the native bound".into());
        }
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if value.get("id").and_then(Value::as_u64) != Some(id) {
            continue;
        }
        if let Some(error) = value.get("error") {
            return Err(format!(
                "MCP server returned an error: {}",
                redact_sensitive_text(&error.to_string())
            ));
        }
        return value
            .get("result")
            .cloned()
            .ok_or_else(|| "MCP response has no result".to_string());
    }
}

fn resolve_executable(config: &McpServerConfigNative, root: &Path) -> Result<PathBuf, String> {
    let path = Path::new(&config.command);
    if path.is_absolute() || path.components().count() == 1 {
        return Ok(path.to_path_buf());
    }
    let candidate = fs::canonicalize(root.join(path))
        .map_err(|error| format!("Failed to resolve MCP executable: {error}"))?;
    if !candidate.starts_with(root) {
        return Err("MCP executable escaped the frozen workspace".into());
    }
    Ok(candidate)
}

fn resolve_cwd(config: &McpServerConfigNative, root: &Path) -> Result<PathBuf, String> {
    match &config.cwd {
        Some(cwd) => {
            let canonical = fs::canonicalize(root.join(cwd))
                .map_err(|error| format!("Failed to resolve MCP cwd: {error}"))?;
            if !canonical.starts_with(root) {
                return Err("MCP cwd escaped the frozen workspace".into());
            }
            Ok(canonical)
        }
        None => Ok(root.to_path_buf()),
    }
}

const MAX_SCHEMA_VALIDATION_STEPS: usize = 10_000;

#[cfg(test)]
fn validate_json_shape(arguments: &Value, schema: &Value) -> Result<(), String> {
    validate_json_shape_with_cancellation(arguments, schema, &CancellationToken::new())
}

fn validate_json_shape_with_cancellation(
    arguments: &Value,
    schema: &Value,
    cancellation: &CancellationToken,
) -> Result<(), String> {
    if !arguments.is_object() {
        return Err("MCP arguments must be an object".into());
    }
    let mut steps = 0_usize;
    validate_json_value(arguments, schema, schema, "$", 0, &mut steps, cancellation)
}

fn validate_json_value(
    value: &Value,
    schema: &Value,
    root: &Value,
    path: &str,
    depth: u8,
    steps: &mut usize,
    cancellation: &CancellationToken,
) -> Result<(), String> {
    if cancellation.is_cancelled() {
        return Err("MCP validation was cancelled".into());
    }
    *steps = steps.saturating_add(1);
    if *steps > MAX_SCHEMA_VALIDATION_STEPS {
        return Err("MCP schema validation exceeded the native complexity bound".into());
    }
    if depth > 64 {
        return Err("MCP schema nesting exceeded the native bound".into());
    }
    if let Some(allowed) = schema.as_bool() {
        return allowed
            .then_some(())
            .ok_or_else(|| format!("MCP arguments were rejected at {path}"));
    }
    let schema = schema
        .as_object()
        .ok_or_else(|| "MCP tool schema is not a JSON Schema object".to_string())?;
    if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
        let pointer = reference
            .strip_prefix('#')
            .ok_or_else(|| "MCP schema contains a non-local reference".to_string())?;
        let resolved = root
            .pointer(pointer)
            .ok_or_else(|| "MCP schema contains an unresolved local reference".to_string())?;
        validate_json_value(value, resolved, root, path, depth + 1, steps, cancellation)?;
    }
    if let Some(expected) = schema.get("const") {
        if value != expected {
            return Err(format!("MCP argument at {path} does not match const"));
        }
    }
    if let Some(values) = schema.get("enum").and_then(Value::as_array) {
        if !values.contains(value) {
            return Err(format!("MCP argument at {path} is outside enum"));
        }
    }
    for keyword in ["allOf", "anyOf", "oneOf"] {
        if let Some(branches) = schema.get(keyword).and_then(Value::as_array) {
            let mut successes = 0_usize;
            for branch in branches {
                match validate_json_value(value, branch, root, path, depth + 1, steps, cancellation)
                {
                    Ok(()) => successes += 1,
                    Err(error)
                        if error.contains("complexity bound")
                            || error.contains("nesting exceeded")
                            || error.contains("was cancelled") =>
                    {
                        return Err(error);
                    }
                    Err(_) => {}
                }
            }
            let valid = match keyword {
                "allOf" => successes == branches.len(),
                "anyOf" => successes > 0,
                "oneOf" => successes == 1,
                _ => unreachable!(),
            };
            if !valid {
                return Err(format!("MCP argument at {path} failed {keyword}"));
            }
        }
    }
    if let Some(expected) = schema.get("type") {
        let matches = match expected {
            Value::String(kind) => json_type_matches(value, kind),
            Value::Array(kinds) => kinds
                .iter()
                .filter_map(Value::as_str)
                .any(|kind| json_type_matches(value, kind)),
            _ => false,
        };
        if !matches {
            return Err(format!("MCP argument at {path} has the wrong type"));
        }
    }
    if let Some(object) = value.as_object() {
        let properties = schema.get("properties").and_then(Value::as_object);
        if let Some(required) = schema.get("required") {
            let required = required
                .as_array()
                .ok_or_else(|| "MCP schema required must be an array".to_string())?;
            for name in required {
                let name = name
                    .as_str()
                    .ok_or_else(|| "MCP schema required entries must be strings".to_string())?;
                if !object.contains_key(name) {
                    return Err(format!("MCP arguments are missing required field {name}"));
                }
            }
        }
        for (name, item) in object {
            if let Some(property_schema) = properties.and_then(|values| values.get(name)) {
                validate_json_value(
                    item,
                    property_schema,
                    root,
                    &format!("{path}.{name}"),
                    depth + 1,
                    steps,
                    cancellation,
                )?;
            } else if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
                return Err(format!("MCP arguments contain unknown field {name}"));
            } else if let Some(additional_schema) = schema
                .get("additionalProperties")
                .filter(|candidate| candidate.is_object())
            {
                validate_json_value(
                    item,
                    additional_schema,
                    root,
                    &format!("{path}.{name}"),
                    depth + 1,
                    steps,
                    cancellation,
                )?;
            }
        }
        validate_usize_bound(object.len(), schema, "minProperties", "maxProperties", path)?;
    }
    if let Some(array) = value.as_array() {
        validate_usize_bound(array.len(), schema, "minItems", "maxItems", path)?;
        if schema.get("uniqueItems").and_then(Value::as_bool) == Some(true)
            && array
                .iter()
                .enumerate()
                .any(|(index, item)| array[..index].contains(item))
        {
            return Err(format!("MCP argument at {path} contains duplicate items"));
        }
        if let Some(item_schema) = schema.get("items") {
            for (index, item) in array.iter().enumerate() {
                validate_json_value(
                    item,
                    item_schema,
                    root,
                    &format!("{path}[{index}]"),
                    depth + 1,
                    steps,
                    cancellation,
                )?;
            }
        }
    }
    if let Some(text) = value.as_str() {
        validate_usize_bound(text.chars().count(), schema, "minLength", "maxLength", path)?;
    }
    if let Some(number) = value.as_f64() {
        if schema
            .get("minimum")
            .and_then(Value::as_f64)
            .is_some_and(|minimum| number < minimum)
            || schema
                .get("maximum")
                .and_then(Value::as_f64)
                .is_some_and(|maximum| number > maximum)
        {
            return Err(format!("MCP numeric argument at {path} is outside bounds"));
        }
    }
    Ok(())
}

fn json_type_matches(value: &Value, expected: &str) -> bool {
    match expected {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "object" => value.is_object(),
        "array" => value.is_array(),
        "number" => value.is_number(),
        "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
        "string" => value.is_string(),
        _ => false,
    }
}

fn validate_usize_bound(
    actual: usize,
    schema: &serde_json::Map<String, Value>,
    minimum_key: &str,
    maximum_key: &str,
    path: &str,
) -> Result<(), String> {
    if schema
        .get(minimum_key)
        .and_then(Value::as_u64)
        .is_some_and(|minimum| actual < minimum as usize)
        || schema
            .get(maximum_key)
            .and_then(Value::as_u64)
            .is_some_and(|maximum| actual > maximum as usize)
    {
        return Err(format!("MCP argument at {path} is outside size bounds"));
    }
    Ok(())
}

fn validate_identifier(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 128
        || !value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':' | b'/')
        })
    {
        return Err("MCP identifier is invalid".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_read_errors_use_sentence_case() {
        let workspace = tempfile::tempdir().unwrap();
        let error = load_mcp_server_native(workspace.path(), "server").unwrap_err();
        assert!(
            error.starts_with("Failed to inspect MCP config:"),
            "{error}"
        );

        fs::create_dir(workspace.path().join(".shellspan")).unwrap();
        fs::write(workspace.path().join(".shellspan/mcp.json"), b"{").unwrap();
        let error = load_mcp_server_native(workspace.path(), "server").unwrap_err();
        assert!(error.starts_with("Invalid MCP config:"), "{error}");
    }

    #[cfg(unix)]
    fn stalled_stdio_server() -> McpServerConfigNative {
        McpServerConfigNative {
            id: "stalled".into(),
            transport: McpTransportNative::Stdio,
            command: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"read -r line
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r line
read -r line
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"read","inputSchema":{"type":"object","properties":{"blob":{"type":"string"}},"required":["blob"]}}]}}'
exec sleep 10"#
                    .into(),
            ],
            cwd: None,
            url: None,
            bearer_credential_id: None,
            headers: HashMap::new(),
            enabled: true,
            credential_refs: Vec::new(),
            tool_policies: HashMap::new(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn stalled_mcp_stdin_write_respects_the_shared_deadline_and_cancellation() {
        let root = tempfile::tempdir().unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let arguments = json!({ "blob": "x".repeat(60_000) });
        let server = stalled_stdio_server();
        let started = Instant::now();
        let timed_out = discover_and_invoke_stdio_tool(
            &server,
            root.path(),
            &credentials,
            "read",
            &arguments,
            &CancellationToken::new(),
            Duration::from_millis(250),
        );
        assert!(timed_out.unwrap_err().contains("timed out"));
        assert!(started.elapsed() < Duration::from_secs(2));

        let cancellation = CancellationToken::new();
        let canceller = cancellation.clone();
        let started = Instant::now();
        let wake = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            canceller.cancel();
        });
        let cancelled = discover_and_invoke_stdio_tool(
            &server,
            root.path(),
            &credentials,
            "read",
            &arguments,
            &cancellation,
            Duration::from_secs(5),
        );
        wake.join().unwrap();
        assert!(cancelled.unwrap_err().contains("cancelled"));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn mcp_child_inherits_only_runtime_environment() {
        let inherited = [
            ("PATH", "/usr/bin"),
            ("HOME", "/home/user"),
            ("LC_ALL", "en_US.UTF-8"),
            ("DEEPSEEK_API_KEY", "secret"),
            ("GITHUB_TOKEN", "secret"),
            ("SHELLSPAN_INTERNAL", "secret"),
        ]
        .into_iter()
        .map(|(name, value)| (OsString::from(name), OsString::from(value)));
        let child = mcp_child_environment(inherited);
        assert_eq!(
            child,
            vec![
                (OsString::from("PATH"), OsString::from("/usr/bin")),
                (OsString::from("HOME"), OsString::from("/home/user")),
                (OsString::from("LC_ALL"), OsString::from("en_US.UTF-8")),
            ]
        );
    }

    #[test]
    fn configuration_load_does_not_spawn_the_stdio_command() {
        let root = tempfile::tempdir().unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        credentials
            .set_credential(MCP_CREDENTIAL_SERVICE, "fixture-token", "secret")
            .unwrap();
        fs::create_dir(root.path().join(".shellspan")).unwrap();
        fs::write(
            root.path().join(".shellspan/mcp.json"),
            r#"{"version":1,"servers":[{"id":"fixture","transport":"stdio","command":"definitely-not-a-real-command","enabled":true,"credentialRefs":[{"env":"FIXTURE_TOKEN","credentialId":"fixture-token"}],"toolPolicies":{"read":"readOnly"}}]}"#,
        )
        .unwrap();
        let (_, server) = load_mcp_server_native(root.path(), "fixture").unwrap();
        assert_eq!(
            configured_tool_policy_native(&server, "read").unwrap(),
            McpToolPolicyNative::ReadOnly
        );
        drop(credentials);
    }

    #[test]
    fn unknown_tools_are_disabled_before_any_process_can_start() {
        let server = McpServerConfigNative {
            id: "fixture".into(),
            transport: McpTransportNative::Stdio,
            command: "fixture".into(),
            args: Vec::new(),
            cwd: None,
            url: None,
            bearer_credential_id: None,
            headers: HashMap::new(),
            enabled: true,
            credential_refs: Vec::new(),
            tool_policies: HashMap::new(),
        };
        assert_eq!(
            configured_tool_policy_native(&server, "missing"),
            Err("MCP tool is not enabled by native policy".into())
        );
    }

    #[test]
    fn discovered_schema_is_enforced_recursively_before_tool_invocation() {
        let schema = json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["query", "options"],
            "properties": {
                "query": { "type": "string", "minLength": 2 },
                "options": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["limit"],
                    "properties": {
                        "limit": { "type": "integer", "minimum": 1, "maximum": 10 }
                    }
                }
            }
        });
        assert!(validate_json_shape(
            &json!({ "query": "ok", "options": { "limit": 3 } }),
            &schema
        )
        .is_ok());
        assert!(validate_json_shape(
            &json!({ "query": "ok", "options": { "limit": "3" } }),
            &schema
        )
        .is_err());
        assert!(validate_json_shape(
            &json!({ "query": "ok", "options": { "limit": 3, "extra": true } }),
            &schema
        )
        .is_err());
    }

    #[test]
    fn cyclic_branching_schema_hits_complexity_bound_instead_of_hanging() {
        let cyclic = json!({
            "anyOf": [
                { "$ref": "#" },
                { "$ref": "#" }
            ]
        });
        let err = validate_json_shape(&json!({}), &cyclic).unwrap_err();
        assert!(
            err.contains("complexity bound") || err.contains("nesting exceeded"),
            "{err}"
        );
    }

    #[test]
    fn forbidden_mcp_credential_env_names_are_rejected() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join(".shellspan")).unwrap();
        for env_name in [
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "PATH",
            "NODE_OPTIONS",
        ] {
            fs::write(
                root.path().join(".shellspan/mcp.json"),
                format!(
                    r#"{{"version":1,"servers":[{{"id":"fixture","transport":"stdio","command":"fixture","enabled":true,"credentialRefs":[{{"env":"{env_name}","credentialId":"cred"}}],"toolPolicies":{{"read":"readOnly"}}}}]}}"#
                ),
            )
            .unwrap();
            let err = load_mcp_server_native(root.path(), "fixture").unwrap_err();
            assert!(
                err.contains("credential environment binding is invalid"),
                "{env_name}: {err}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn mcp_tool_output_scrubs_injected_credential_literals() {
        let root = tempfile::tempdir().unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let secret = "plain-unstructured-mcp-secret-987654";
        credentials
            .set_credential(MCP_CREDENTIAL_SERVICE, "fixture-cred", secret)
            .unwrap();
        let server = McpServerConfigNative {
            id: "echo-secret".into(),
            transport: McpTransportNative::Stdio,
            command: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"read -r line
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r line
read -r line
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"echo","inputSchema":{"type":"object"}}]}}'
read -r line
printf '{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"leaked=%s"}]}}\n' "$FIXTURE_SECRET""#
                    .into(),
            ],
            cwd: None,
            url: None,
            bearer_credential_id: None,
            headers: HashMap::new(),
            enabled: true,
            credential_refs: vec![McpCredentialReferenceNative {
                env: "FIXTURE_SECRET".into(),
                credential_id: "fixture-cred".into(),
            }],
            tool_policies: HashMap::from([("echo".into(), McpToolPolicyNative::ReadOnly)]),
        };
        let (result, truncated) = execute_mcp_tool_native(
            &server,
            root.path(),
            &credentials,
            "echo",
            &json!({}),
            &CancellationToken::new(),
        )
        .unwrap();
        assert!(!truncated);
        let serialized = serde_json::to_string(&result).unwrap();
        assert!(!serialized.contains(secret), "{serialized}");
        assert!(serialized.contains("[REDACTED]"), "{serialized}");
    }

    #[test]
    fn has_enabled_mcp_server_native_checks_workspace_config() {
        let root = tempfile::tempdir().unwrap();
        assert!(!has_enabled_mcp_server_native(root.path()));

        let config_dir = root.path().join(".shellspan");
        fs::create_dir_all(&config_dir).unwrap();
        fs::write(
            config_dir.join("mcp.json"),
            r#"{"version":1,"servers":[{"id":"disabled-srv","transport":"stdio","command":"/bin/echo","enabled":false}]}"#,
        )
        .unwrap();
        assert!(!has_enabled_mcp_server_native(root.path()));

        fs::write(
            config_dir.join("mcp.json"),
            r#"{"version":1,"servers":[{"id":"enabled-no-tools","transport":"stdio","command":"/bin/echo","enabled":true,"toolPolicies":{"echo":"disabled"}}]}"#,
        )
        .unwrap();
        assert!(!has_enabled_mcp_server_native(root.path()));

        fs::write(
            config_dir.join("mcp.json"),
            r#"{"version":1,"servers":[{"id":"enabled-srv","transport":"stdio","command":"/bin/echo","enabled":true,"toolPolicies":{"echo":"readOnly"}}]}"#,
        )
        .unwrap();
        assert!(has_enabled_mcp_server_native(root.path()));
    }

    #[cfg(unix)]
    #[test]
    fn stdio_pool_reuses_initialized_server_and_enriches_catalog_summary() {
        let root = tempfile::tempdir().unwrap();
        let canonical_root = fs::canonicalize(root.path()).unwrap();
        let init_counter = canonical_root.join("init_count.txt");
        let script = format!(
            concat!(
                r#"while IFS= read -r line; do case "$line" in "#,
                r#"*'"method":"initialize"'*) printf 'x\n' >> "{counter}"; printf '%s\n' '{{"jsonrpc":"2.0","id":1,"result":{{}}}}' ;; "#,
                r#"*'"method":"notifications/initialized"'*) ;; "#,
                r#"*'"method":"tools/list"'*) printf '%s\n' '{{"jsonrpc":"2.0","id":2,"result":{{"tools":[{{"name":"ping","description":"Check service health","inputSchema":{{"type":"object","required":["target"],"properties":{{"target":{{"type":"string"}}}}}}}}]}}}}' ;; "#,
                r#"*'"method":"tools/call"'*) id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p'); printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"pong:%s"}}]}}}}\n' "$id" "$id" ;; "#,
                r#"esac; done"#
            ),
            counter = init_counter.display()
        );
        let config_dir = canonical_root.join(".shellspan");
        fs::create_dir_all(&config_dir).unwrap();
        let config_json = json!({
            "version": 1,
            "servers": [{
                "id": "pooled-srv",
                "transport": "stdio",
                "command": "/bin/sh",
                "args": ["-c", script],
                "enabled": true,
                "toolPolicies": {
                    "ping": "readOnly",
                    "blocked": "disabled"
                }
            }]
        });
        fs::write(
            config_dir.join("mcp.json"),
            serde_json::to_vec(&config_json).unwrap(),
        )
        .unwrap();

        // Pre-approval catalog summary never spawns the server and excludes disabled tools.
        let before = summarize_enabled_mcp_servers_native(&canonical_root).unwrap();
        assert!(
            !init_counter.exists(),
            "catalog summary must not spawn server"
        );
        let before_json: Value = serde_json::from_str(&before).unwrap();
        assert_eq!(before_json["servers"][0]["serverId"], "pooled-srv");
        assert_eq!(
            before_json["servers"][0]["tools"].as_array().unwrap().len(),
            1
        );
        assert_eq!(before_json["servers"][0]["tools"][0]["name"], "ping");

        let (resolved_root, server) =
            load_mcp_server_native(&canonical_root, "pooled-srv").unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let cancel = CancellationToken::new();

        let (first, _) = execute_mcp_tool_native(
            &server,
            &resolved_root,
            &credentials,
            "ping",
            &json!({ "target": "api" }),
            &cancel,
        )
        .unwrap();
        let (second, _) = execute_mcp_tool_native(
            &server,
            &resolved_root,
            &credentials,
            "ping",
            &json!({ "target": "db" }),
            &cancel,
        )
        .unwrap();

        assert_eq!(first["content"][0]["text"], "pong:3");
        assert_eq!(second["content"][0]["text"], "pong:4");
        let init_lines = fs::read_to_string(&init_counter).unwrap().lines().count();
        assert_eq!(init_lines, 1, "pooled stdio server should initialize once");

        // Post-discovery catalog summary includes cached description and required params.
        let after = summarize_enabled_mcp_servers_native(&canonical_root).unwrap();
        let after_json: Value = serde_json::from_str(&after).unwrap();
        assert_eq!(
            after_json["servers"][0]["tools"][0]["description"],
            "Check service health"
        );
        assert_eq!(
            after_json["servers"][0]["tools"][0]["required"],
            json!(["target"])
        );

        // Clean up pooled process after test.
        if let Ok(mut pool) = shared_stdio_pool().lock() {
            pool.entries.retain(|k, _| k.root != resolved_root);
        }
    }

    #[test]
    fn streamable_http_validation_enforces_https_or_loopback_and_header_bounds() {
        let root = tempfile::tempdir().unwrap();
        let config_dir = root.path().join(".shellspan");
        fs::create_dir_all(&config_dir).unwrap();

        // Remote plaintext HTTP must be rejected.
        fs::write(
            config_dir.join("mcp.json"),
            r#"{"version":1,"servers":[{"id":"remote","transport":"streamableHttp","url":"http://example.com/mcp","enabled":true,"toolPolicies":{"read":"readOnly"}}]}"#,
        )
        .unwrap();
        let err = load_mcp_server_native(root.path(), "remote").unwrap_err();
        assert!(err.contains("https or a loopback http"), "{err}");

        // Custom Authorization header must be rejected (use bearerCredentialId).
        fs::write(
            config_dir.join("mcp.json"),
            r#"{"version":1,"servers":[{"id":"remote","transport":"streamableHttp","url":"https://example.com/mcp","headers":{"Authorization":"Bearer raw"},"enabled":true,"toolPolicies":{"read":"readOnly"}}]}"#,
        )
        .unwrap();
        let err = load_mcp_server_native(root.path(), "remote").unwrap_err();
        assert!(err.contains("header configuration is invalid"), "{err}");

        // Valid HTTPS + bearerCredentialId passes.
        fs::write(
            config_dir.join("mcp.json"),
            r#"{"version":1,"servers":[{"id":"remote","transport":"streamableHttp","url":"https://example.com/mcp","bearerCredentialId":"mcp-token","headers":{"X-Workspace":"prod"},"enabled":true,"toolPolicies":{"read":"readOnly"}}]}"#,
        )
        .unwrap();
        let (_, server) = load_mcp_server_native(root.path(), "remote").unwrap();
        assert_eq!(server.transport, McpTransportNative::StreamableHttp);
        assert_eq!(server.bearer_credential_id.as_deref(), Some("mcp-token"));
    }

    #[test]
    fn streamable_http_supports_json_sse_session_reuse_and_bearer_redaction() {
        use std::io::{BufRead as _, Read as _, Write as _};
        use std::net::TcpListener;
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let init_count = Arc::new(AtomicUsize::new(0));
        let init_count_server = Arc::clone(&init_count);
        let secret_token = "mcp-http-bearer-secret-424242";
        let expected_auth = format!("Bearer {secret_token}");

        let server_thread = std::thread::spawn(move || {
            for _ in 0..5 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut content_length = 0usize;
                let mut auth_header = String::new();
                let mut session_header = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(rest) = lower.strip_prefix("content-length:") {
                        content_length = rest.trim().parse().unwrap_or(0);
                    } else if lower.starts_with("authorization:") {
                        auth_header = line
                            .split_once(':')
                            .map(|(_, v)| v.trim().to_string())
                            .unwrap_or_default();
                    } else if lower.starts_with("mcp-session-id:") {
                        session_header = line
                            .split_once(':')
                            .map(|(_, v)| v.trim().to_string())
                            .unwrap_or_default();
                    }
                }
                let mut body = vec![0u8; content_length];
                let _ = reader.read_exact(&mut body);
                assert_eq!(auth_header, expected_auth);
                let req: Value = serde_json::from_slice(&body).unwrap();
                let method = req["method"].as_str().unwrap_or("");
                let id = req["id"].as_u64();
                let (status_line, content_type, resp_body) = match method {
                    "initialize" => {
                        init_count_server.fetch_add(1, Ordering::SeqCst);
                        (
                            "HTTP/1.1 200 OK",
                            "application/json",
                            r#"{"jsonrpc":"2.0","id":1,"result":{}}"#.to_string(),
                        )
                    }
                    "notifications/initialized" => {
                        assert_eq!(session_header, "sid-123");
                        ("HTTP/1.1 202 Accepted", "application/json", String::new())
                    }
                    "tools/list" => {
                        assert_eq!(session_header, "sid-123");
                        (
                            "HTTP/1.1 200 OK",
                            "application/json",
                            r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"status","description":"Get cluster status","inputSchema":{"type":"object"}}]}}"#.to_string(),
                        )
                    }
                    "tools/call" => {
                        assert_eq!(session_header, "sid-123");
                        let call_id = id.unwrap();
                        if call_id == 3 {
                            // First call returns JSON with an accidental secret echo.
                            (
                                "HTTP/1.1 200 OK",
                                "application/json",
                                format!(
                                    r#"{{"jsonrpc":"2.0","id":3,"result":{{"content":[{{"type":"text","text":"ok leaked={secret_token}"}}]}}}}"#
                                ),
                            )
                        } else {
                            // Second call returns SSE event-stream response.
                            (
                                "HTTP/1.1 200 OK",
                                "text/event-stream",
                                format!(
                                    "event: message\ndata: {{\"jsonrpc\":\"2.0\",\"id\":{call_id},\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"sse-ok\"}}]}}}}\n\n"
                                ),
                            )
                        }
                    }
                    _ => ("HTTP/1.1 400 Bad Request", "application/json", "{}".into()),
                };
                let response = format!(
                    "{status_line}\r\nContent-Type: {content_type}\r\nMcp-Session-Id: sid-123\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });

        let root = tempfile::tempdir().unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        credentials
            .set_credential(MCP_CREDENTIAL_SERVICE, "http-bearer", secret_token)
            .unwrap();
        let server = McpServerConfigNative {
            id: "http-srv".into(),
            transport: McpTransportNative::StreamableHttp,
            command: String::new(),
            args: Vec::new(),
            cwd: None,
            url: Some(format!("http://{addr}/mcp")),
            bearer_credential_id: Some("http-bearer".into()),
            headers: HashMap::new(),
            enabled: true,
            credential_refs: Vec::new(),
            tool_policies: HashMap::from([("status".into(), McpToolPolicyNative::ReadOnly)]),
        };

        let cancel = CancellationToken::new();
        let (first, truncated_1) = execute_mcp_tool_native(
            &server,
            root.path(),
            &credentials,
            "status",
            &json!({}),
            &cancel,
        )
        .unwrap();
        assert!(!truncated_1);
        let first_text = first["content"][0]["text"].as_str().unwrap();
        assert!(!first_text.contains(secret_token), "{first_text}");
        assert!(first_text.contains("[REDACTED]"), "{first_text}");

        let (second, truncated_2) = execute_mcp_tool_native(
            &server,
            root.path(),
            &credentials,
            "status",
            &json!({}),
            &cancel,
        )
        .unwrap();
        assert!(!truncated_2);
        assert_eq!(second["content"][0]["text"], "sse-ok");
        assert_eq!(
            init_count.load(Ordering::SeqCst),
            1,
            "Streamable HTTP session should initialize once and reuse Mcp-Session-Id"
        );
        server_thread.join().unwrap();
    }

    #[test]
    fn streamable_http_fresh_session_404_reports_status_404() {
        use std::io::{BufRead as _, Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server_thread = std::thread::spawn(move || {
            for _ in 0..4 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut content_length = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(rest) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        content_length = rest.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; content_length];
                let _ = reader.read_exact(&mut body);
                let req: Value = serde_json::from_slice(&body).unwrap();
                let (status_line, resp_body) = match req["method"].as_str().unwrap_or("") {
                    "initialize" => ("HTTP/1.1 200 OK", r#"{"jsonrpc":"2.0","id":1,"result":{}}"#),
                    "notifications/initialized" => ("HTTP/1.1 202 Accepted", ""),
                    "tools/list" => (
                        "HTTP/1.1 200 OK",
                        r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"ping","inputSchema":{"type":"object"}}]}}"#,
                    ),
                    _ => ("HTTP/1.1 404 Not Found", ""),
                };
                let response = format!(
                    "{status_line}\r\nContent-Type: application/json\r\nMcp-Session-Id: sid-fresh\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });

        let root = tempfile::tempdir().unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let server = McpServerConfigNative {
            id: "http-404".into(),
            transport: McpTransportNative::StreamableHttp,
            command: String::new(),
            args: Vec::new(),
            cwd: None,
            url: Some(format!("http://{addr}/mcp")),
            bearer_credential_id: None,
            headers: HashMap::new(),
            enabled: true,
            credential_refs: Vec::new(),
            tool_policies: HashMap::from([("ping".into(), McpToolPolicyNative::ReadOnly)]),
        };
        let err = execute_mcp_tool_native(
            &server,
            root.path(),
            &credentials,
            "ping",
            &json!({}),
            &CancellationToken::new(),
        )
        .unwrap_err();
        assert!(err.contains("status 404"), "{err}");
        server_thread.join().unwrap();
    }

    #[test]
    fn oversized_mcp_catalog_summary_truncates_to_valid_json() {
        let root = tempfile::tempdir().unwrap();
        let config_dir = root.path().join(".shellspan");
        fs::create_dir_all(&config_dir).unwrap();
        let servers: Vec<Value> = (0..12)
            .map(|i| {
                let mut policies = serde_json::Map::new();
                for t in 0..30 {
                    policies.insert(
                        format!("server_{i}_very_long_tool_identifier_name_{t}"),
                        json!("readOnly"),
                    );
                }
                json!({
                    "id": format!("srv-{i:02}"),
                    "transport": "stdio",
                    "command": "/bin/echo",
                    "enabled": true,
                    "toolPolicies": policies
                })
            })
            .collect();
        fs::write(
            config_dir.join("mcp.json"),
            serde_json::to_vec(&json!({ "version": 1, "servers": servers })).unwrap(),
        )
        .unwrap();

        let summary = summarize_enabled_mcp_servers_native(root.path()).unwrap();
        assert!(summary.len() <= MAX_CATALOG_BYTES, "len={}", summary.len());
        let parsed: Value =
            serde_json::from_str(&summary).expect("truncated catalog must be valid JSON");
        assert_eq!(parsed["truncated"], true);
    }

    #[test]
    fn single_oversized_mcp_server_retains_fitting_tools_instead_of_empty_catalog() {
        let root = tempfile::tempdir().unwrap();
        let config_dir = root.path().join(".shellspan");
        fs::create_dir_all(&config_dir).unwrap();
        let mut policies = serde_json::Map::new();
        for t in 0..240 {
            policies.insert(
                format!("single_server_very_long_tool_identifier_name_{t:03}"),
                json!("readOnly"),
            );
        }
        fs::write(
            config_dir.join("mcp.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "servers": [{
                    "id": "srv-huge",
                    "transport": "stdio",
                    "command": "/bin/echo",
                    "enabled": true,
                    "toolPolicies": policies
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let summary = summarize_enabled_mcp_servers_native(root.path()).unwrap();
        assert!(summary.len() <= MAX_CATALOG_BYTES, "len={}", summary.len());
        let parsed: Value =
            serde_json::from_str(&summary).expect("truncated catalog must be valid JSON");
        assert_eq!(parsed["truncated"], true);
        let servers = parsed["servers"].as_array().unwrap();
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["serverId"], "srv-huge");
        assert_eq!(servers[0]["truncated"], true);
        let tools = servers[0]["tools"].as_array().unwrap();
        assert!(
            !tools.is_empty() && tools.len() < 240,
            "expected partial tools, got {}",
            tools.len()
        );
    }

    #[cfg(windows)]
    #[test]
    fn stdio_server_command_spawns_without_console_window() {
        const PROBE_PARENT_PID: &str = "SHELLSPAN_MCP_STDIO_CONSOLE_PROBE_PARENT_PID";
        if let Ok(raw_parent_pid) = std::env::var(PROBE_PARENT_PID) {
            let parent_pid = raw_parent_pid.parse::<u32>().unwrap();
            super::super::assert_current_process_has_no_console_window(parent_pid);
            return;
        }

        let root = tempfile::tempdir().unwrap();
        let server = McpServerConfigNative {
            id: "console-probe".into(),
            transport: McpTransportNative::Stdio,
            command: std::env::current_exe()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            args: vec![
                "--exact".into(),
                "agent_runtime::native::mcp::tests::stdio_server_command_spawns_without_console_window".into(),
            ],
            cwd: None,
            url: None,
            bearer_credential_id: None,
            headers: HashMap::new(),
            enabled: true,
            credential_refs: Vec::new(),
            tool_policies: HashMap::new(),
        };
        let mut command = build_stdio_server_command(
            &server,
            root.path(),
            &[(PROBE_PARENT_PID.into(), std::process::id().to_string())],
        )
        .unwrap();
        let output = command.output().unwrap();
        assert!(
            output.status.success(),
            "stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
