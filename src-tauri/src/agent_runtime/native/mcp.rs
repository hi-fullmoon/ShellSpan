use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::keychain::{CredentialManager, MCP_CREDENTIAL_SERVICE};
use crate::redaction::{redact_json_value, redact_sensitive_text};

const MAX_CONFIG_BYTES: u64 = 256 * 1024;
const MAX_SERVERS: usize = 16;
const MAX_TOOLS: usize = 256;
const MAX_SCHEMA_BYTES: usize = 128 * 1024;
const MAX_ARGUMENT_BYTES: usize = 64 * 1024;
const MAX_RESULT_BYTES: usize = 256 * 1024;
const TIMEOUT: Duration = Duration::from_secs(15);
const WAIT_POLL: Duration = Duration::from_millis(50);

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum McpTransportNative {
    Stdio,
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
    transport: McpTransportNative,
    pub(super) command: String,
    #[serde(default)]
    pub(super) args: Vec<String>,
    #[serde(default)]
    pub(super) cwd: Option<String>,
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

#[derive(Debug)]
struct DiscoveredToolNative {
    name: String,
    input_schema: Value,
}

pub(crate) fn has_enabled_mcp_server_native(workspace_root: &Path) -> bool {
    let Ok(root) = canonical_workspace_root(workspace_root) else {
        return false;
    };
    let Some(root_str) = root.to_str() else {
        return false;
    };
    let Ok(reader) = super::scoped_read::LocalScopedReader::open(root_str) else {
        return false;
    };
    let Ok(file) = reader.open_regular_file(".shellspan/mcp.json") else {
        return false;
    };
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if !metadata.is_file() || metadata.len() > MAX_CONFIG_BYTES {
        return false;
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    if file
        .take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 > MAX_CONFIG_BYTES
    {
        return false;
    }
    let Ok(config) = serde_json::from_slice::<McpConfigFileNative>(&bytes) else {
        return false;
    };
    config.version == 1
        && config.servers.len() <= MAX_SERVERS
        && config.servers.iter().any(|server| {
            server.enabled
                && server
                    .tool_policies
                    .values()
                    .any(|policy| !matches!(policy, McpToolPolicyNative::Disabled))
        })
}

pub(super) fn load_mcp_server_native(
    workspace_root: &Path,
    server_id: &str,
) -> Result<(PathBuf, McpServerConfigNative), String> {
    validate_identifier(server_id)?;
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
    let (result, secrets) = discover_and_invoke_stdio_tool(
        server,
        root,
        credentials,
        tool_name,
        arguments,
        cancellation,
        TIMEOUT,
    )?;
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

fn validate_server_config(root: &Path, server: &McpServerConfigNative) -> Result<(), String> {
    validate_identifier(&server.id)?;
    if server.transport != McpTransportNative::Stdio
        || server.command.trim().is_empty()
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
            || !reference
                .env
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
            || is_forbidden_mcp_credential_env(&reference.env)
            || !envs.insert(&reference.env)
        {
            return Err("MCP credential environment binding is invalid".into());
        }
        validate_identifier(&reference.credential_id)?;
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
                input_schema: schema,
            })
        })
        .collect()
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
    command
        .env_clear()
        .envs(mcp_child_environment(std::env::vars_os()));
    let mut secrets = Vec::with_capacity(config.credential_refs.len());
    for reference in &config.credential_refs {
        let value = credentials
            .get_credential(MCP_CREDENTIAL_SERVICE, &reference.credential_id)?
            .ok_or_else(|| "MCP native credential reference could not be resolved".to_string())?;
        if !value.is_empty() {
            secrets.push(value.clone());
        }
        command.env(&reference.env, value);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Failed to start MCP stdio server: {error}"))?;
    let deadline = Instant::now() + timeout;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "MCP server stdin is unavailable".to_string())?;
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
    let result = (|| {
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "MCP server stdout is unavailable".to_string())?;
        let (sender, receiver) = mpsc::sync_channel(64);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            for _ in 0..1_024 {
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
        send_json(
            &writer_tx,
            &json!({
                "jsonrpc":"2.0", "id":1, "method":"initialize",
                "params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"ShellSpan","version":"2.1.0"}}
            }),
            deadline,
            cancellation,
        )?;
        wait_for_response(&receiver, 1, deadline, cancellation)?;
        send_json(
            &writer_tx,
            &json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}),
            deadline,
            cancellation,
        )?;
        send_json(
            &writer_tx,
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
            deadline,
            cancellation,
        )?;
        let discovered = wait_for_response(&receiver, 2, deadline, cancellation)?;
        let tool = parse_discovered_tools(&discovered)?
            .into_iter()
            .find(|tool| tool.name == tool_name)
            .ok_or_else(|| "MCP server did not advertise the approved tool".to_string())?;
        validate_json_shape_with_cancellation(arguments, &tool.input_schema, cancellation)?;
        send_json(
            &writer_tx,
            &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":tool_name,"arguments":arguments}}),
            deadline,
            cancellation,
        )?;
        wait_for_response(&receiver, 3, deadline, cancellation)
    })();
    drop(writer_tx);
    #[cfg(unix)]
    {
        let pgid = child.id() as libc::pid_t;
        if pgid > 0 {
            let _ = unsafe { libc::kill(-pgid, libc::SIGKILL) };
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    // A server child may leave another process holding the pipe open. Do not
    // turn a timed-out MCP call into an unbounded Agent cancellation wait.
    if writer.is_finished() {
        let _ = writer.join();
    }
    result.map(|value| (value, secrets))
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
}
