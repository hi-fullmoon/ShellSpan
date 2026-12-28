use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::Deserialize;

use crate::models::{
    RemoteConnectionRequest, RemoteHelperMode, RemoteHelperState, RemoteHelperStatus,
    SshTransportMode,
};
use crate::remote_helper::assets::{
    load_helper_asset, normalize_remote_arch, normalize_remote_os, HelperBinaryAsset,
    EXPECTED_PROTOCOL_VERSION,
};

const SHORT_EXEC_TIMEOUT: Duration = Duration::from_secs(15);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(60);

fn remote_helper_subdir() -> String {
    format!(
        "{}/helper",
        crate::path_utils::remote_server_directory_name()
    )
}

#[derive(Debug, Clone)]
pub(crate) struct RemoteHostProbe {
    pub(crate) os: String,
    pub(crate) arch: String,
    pub(crate) home: String,
    pub(crate) xdg_runtime_dir: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelfCheckOutput {
    ok: bool,
    protocol_version: u32,
    helper_version: String,
    #[serde(default)]
    arch: Option<String>,
}

pub(crate) fn helper_connection_key(connection: &RemoteConnectionRequest) -> String {
    let jump = connection
        .jump_host
        .as_ref()
        .map(|j| format!("{}@{}:{}", j.username, j.host, j.port))
        .unwrap_or_default();
    let alias = connection.openssh_alias.as_deref().unwrap_or("");
    format!(
        "{}|{}|{}@{}:{}|{}",
        connection.transport_mode.as_str(),
        alias,
        connection.username,
        connection.host,
        connection.port,
        jump
    )
}

pub(crate) fn helper_connection_key_from_profile(profile: &crate::models::ProfileRow) -> String {
    let jump = profile
        .jump_host_config
        .as_deref()
        .and_then(|raw| serde_json::from_str::<crate::models::JumpHostConfig>(raw).ok())
        .map(|j| format!("{}@{}:{}", j.username, j.host, j.port))
        .unwrap_or_default();
    let alias = profile.openssh_alias.as_deref().unwrap_or("");
    format!(
        "{}|{}|{}@{}:{}|{}",
        profile.transport_mode.as_str(),
        alias,
        profile.username,
        profile.host,
        profile.port,
        jump
    )
}

pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

pub(crate) fn install_path_for(install_root: &str, version: &str, sha256: &str) -> String {
    let prefix = &sha256[..sha256.len().min(12)];
    format!(
        "{}/{}-{}/shellspan-helper",
        install_root.trim_end_matches('/'),
        version,
        prefix
    )
}

fn validate_remote_dir_path(path: &str) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty()
        || !trimmed.starts_with('/')
        || trimmed.chars().any(|c| c.is_control())
        || trimmed == "/"
    {
        return None;
    }
    Some(trimmed.trim_end_matches('/').to_string())
}

fn parse_probe_stdout(stdout: &str) -> Result<RemoteHostProbe, String> {
    let mut lines = stdout.lines();
    let raw_os = lines.next().unwrap_or_default().trim();
    let raw_arch = lines.next().unwrap_or_default().trim();
    let raw_home = lines.next().unwrap_or_default().trim();
    let raw_xdg = lines.next().unwrap_or_default().trim();

    if raw_os.is_empty() || raw_arch.is_empty() {
        return Err("remote probe returned incomplete OS/architecture information".to_string());
    }
    let home = validate_remote_dir_path(raw_home)
        .ok_or_else(|| format!("remote HOME directory is invalid: {raw_home:?}"))?;
    let xdg_runtime_dir = validate_remote_dir_path(raw_xdg);
    Ok(RemoteHostProbe {
        os: raw_os.to_string(),
        arch: raw_arch.to_string(),
        home,
        xdg_runtime_dir,
    })
}

pub(crate) fn probe_remote_host(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
) -> Result<RemoteHostProbe, String> {
    let script =
        "printf '%s\\n%s\\n%s\\n%s\\n' \"$(uname -s)\" \"$(uname -m)\" \"${HOME:-}\" \"${XDG_RUNTIME_DIR:-}\"";
    let (code, stdout, stderr) = run_remote_exec(connection, known_hosts, script, None)?;
    if code != 0 {
        return Err(format!(
            "remote host probe exited with status {code}: {}",
            stderr.trim()
        ));
    }
    parse_probe_stdout(&stdout)
}

pub(crate) fn probe_remote_helper_status(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    resource_dir: Option<&Path>,
) -> RemoteHelperStatus {
    if connection.remote_helper_mode == RemoteHelperMode::Off {
        return RemoteHelperStatus {
            state: RemoteHelperState::Disabled,
            protocol_version: EXPECTED_PROTOCOL_VERSION,
            version: None,
            arch: None,
            remote_path: None,
            sha256: None,
            capabilities: Vec::new(),
            message: None,
        };
    }

    let probe = match probe_remote_host(connection, known_hosts) {
        Ok(p) => p,
        Err(err) => {
            return RemoteHelperStatus {
                state: RemoteHelperState::Error,
                protocol_version: EXPECTED_PROTOCOL_VERSION,
                version: None,
                arch: None,
                remote_path: None,
                sha256: None,
                capabilities: Vec::new(),
                message: Some(err),
            };
        }
    };

    let Some(norm_os) = normalize_remote_os(&probe.os) else {
        return RemoteHelperStatus {
            state: RemoteHelperState::Unsupported,
            protocol_version: EXPECTED_PROTOCOL_VERSION,
            version: None,
            arch: Some(probe.arch),
            remote_path: None,
            sha256: None,
            capabilities: Vec::new(),
            message: Some(format!(
                "Remote Helper requires Linux (detected {})",
                probe.os
            )),
        };
    };
    if norm_os != "linux" {
        return RemoteHelperStatus {
            state: RemoteHelperState::Unsupported,
            protocol_version: EXPECTED_PROTOCOL_VERSION,
            version: None,
            arch: Some(probe.arch),
            remote_path: None,
            sha256: None,
            capabilities: Vec::new(),
            message: Some(format!(
                "Remote Helper requires 64-bit Linux (detected {})",
                probe.os
            )),
        };
    }
    let Some(norm_arch) = normalize_remote_arch(&probe.arch) else {
        return RemoteHelperStatus {
            state: RemoteHelperState::Unsupported,
            protocol_version: EXPECTED_PROTOCOL_VERSION,
            version: None,
            arch: Some(probe.arch.clone()),
            remote_path: None,
            sha256: None,
            capabilities: Vec::new(),
            message: Some(format!(
                "Unsupported remote CPU architecture: {}",
                probe.arch
            )),
        };
    };

    let asset = match load_helper_asset(resource_dir, norm_os, norm_arch) {
        Ok(a) => a,
        Err(err) => {
            return RemoteHelperStatus {
                state: RemoteHelperState::NotInstalled,
                protocol_version: EXPECTED_PROTOCOL_VERSION,
                version: None,
                arch: Some(norm_arch.to_string()),
                remote_path: None,
                sha256: None,
                capabilities: Vec::new(),
                message: Some(err),
            };
        }
    };

    for root in candidate_install_roots(&probe) {
        let target_path = install_path_for(&root, &asset.version, &asset.sha256);
        if let Ok(check) = verify_installed_binary(connection, known_hosts, &target_path) {
            if check.ok
                && check.protocol_version == asset.protocol_version
                && check.helper_version == asset.version
            {
                return RemoteHelperStatus {
                    state: RemoteHelperState::Ready,
                    protocol_version: check.protocol_version,
                    version: Some(check.helper_version),
                    arch: check.arch.or_else(|| Some(norm_arch.to_string())),
                    remote_path: Some(target_path),
                    sha256: Some(asset.sha256),
                    capabilities: vec![
                        "fs.stat".into(),
                        "fs.list".into(),
                        "fs.read".into(),
                        "fs.search".into(),
                        "fs.write_atomic".into(),
                        "proc.listen_ports".into(),
                        "proc.health_snapshot".into(),
                    ],
                    message: None,
                };
            }
        }
    }

    let target_path = install_path_for(
        &format!("{}/{}", probe.home, remote_helper_subdir()),
        &asset.version,
        &asset.sha256,
    );
    RemoteHelperStatus {
        state: RemoteHelperState::NotInstalled,
        protocol_version: EXPECTED_PROTOCOL_VERSION,
        version: Some(asset.version),
        arch: Some(norm_arch.to_string()),
        remote_path: Some(target_path),
        sha256: Some(asset.sha256),
        capabilities: Vec::new(),
        message: None,
    }
}

pub(crate) fn deploy_remote_helper(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    resource_dir: Option<&Path>,
) -> Result<RemoteHelperStatus, String> {
    let probe = probe_remote_host(connection, known_hosts)?;
    let norm_os = normalize_remote_os(&probe.os)
        .filter(|os| *os == "linux")
        .ok_or_else(|| {
            format!(
                "Remote Helper requires 64-bit Linux (detected {})",
                probe.os
            )
        })?;
    let norm_arch = normalize_remote_arch(&probe.arch)
        .ok_or_else(|| format!("Unsupported remote CPU architecture: {}", probe.arch))?;
    let asset = load_helper_asset(resource_dir, norm_os, norm_arch)?;

    let mut errors = Vec::new();
    for root in candidate_install_roots(&probe) {
        match deploy_to_root(connection, known_hosts, &root, &asset) {
            Ok(path) => {
                prune_old_versions(connection, known_hosts, &root, &asset);
                return Ok(RemoteHelperStatus {
                    state: RemoteHelperState::Ready,
                    protocol_version: asset.protocol_version,
                    version: Some(asset.version),
                    arch: Some(norm_arch.to_string()),
                    remote_path: Some(path),
                    sha256: Some(asset.sha256),
                    capabilities: vec![
                        "fs.stat".into(),
                        "fs.list".into(),
                        "fs.read".into(),
                        "fs.search".into(),
                        "fs.write_atomic".into(),
                        "proc.listen_ports".into(),
                        "proc.health_snapshot".into(),
                    ],
                    message: None,
                });
            }
            Err(err) => errors.push(format!("{root}: {err}")),
        }
    }

    Err(format!(
        "Failed to deploy shellspan-helper: {}",
        errors.join("; ")
    ))
}

pub(crate) fn uninstall_remote_helper(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
) -> Result<RemoteHelperStatus, String> {
    let probe = probe_remote_host(connection, known_hosts)?;
    let expected_suffix = format!("/{}", remote_helper_subdir());
    for root in candidate_install_roots(&probe) {
        // Safety guard: only ever delete the managed `helper` subdirectory under
        // `.shellspan[-dev]-server`, never touching sibling runtime directories.
        if !root.ends_with(&expected_suffix) {
            continue;
        }
        let cmd = format!("rm -rf -- {}", shell_quote(&root));
        let (code, _, stderr) = run_remote_exec(connection, known_hosts, &cmd, None)?;
        if code != 0 {
            return Err(format!(
                "failed to remove remote helper directory {root}: {}",
                stderr.trim()
            ));
        }
    }
    Ok(RemoteHelperStatus {
        state: RemoteHelperState::NotInstalled,
        protocol_version: EXPECTED_PROTOCOL_VERSION,
        version: None,
        arch: normalize_remote_arch(&probe.arch).map(str::to_string),
        remote_path: None,
        sha256: None,
        capabilities: Vec::new(),
        message: None,
    })
}

fn candidate_install_roots(probe: &RemoteHostProbe) -> Vec<String> {
    let subdir = remote_helper_subdir();
    let mut roots = vec![format!("{}/{subdir}", probe.home)];
    if let Some(xdg) = probe.xdg_runtime_dir.as_deref() {
        // Only allow owner-scoped XDG_RUNTIME_DIR, never global /tmp.
        if xdg != "/tmp" && !xdg.starts_with("/tmp/") {
            roots.push(format!("{xdg}/{subdir}"));
        }
    }
    roots
}

fn deploy_to_root(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    install_root: &str,
    asset: &HelperBinaryAsset,
) -> Result<String, String> {
    let final_path = install_path_for(install_root, &asset.version, &asset.sha256);
    if let Ok(check) = verify_installed_binary(connection, known_hosts, &final_path) {
        if check.ok
            && check.protocol_version == asset.protocol_version
            && check.helper_version == asset.version
        {
            return Ok(final_path);
        }
    }

    let server_dir = Path::new(install_root)
        .parent()
        .and_then(|p| p.to_str())
        .unwrap_or(install_root);
    let version_dir = Path::new(&final_path)
        .parent()
        .and_then(|p| p.to_str())
        .ok_or_else(|| "invalid helper version dir".to_string())?;
    let tmp_path = format!("{final_path}.tmp.{}", uuid::Uuid::new_v4().simple());

    // Stream binary directly over SSH stdin -> temp file (zero remote internet needed).
    let upload_cmd = format!(
        "umask 077 && mkdir -p -- {sdir} {root} {vdir} && chmod 700 -- {sdir} {root} {vdir} && cat > {tmp}",
        sdir = shell_quote(server_dir),
        root = shell_quote(install_root),
        vdir = shell_quote(version_dir),
        tmp = shell_quote(&tmp_path),
    );
    let (code, _, stderr) =
        run_remote_exec(connection, known_hosts, &upload_cmd, Some(&asset.bytes))?;
    if code != 0 {
        let _ = run_remote_exec(
            connection,
            known_hosts,
            &format!("rm -f -- {}", shell_quote(&tmp_path)),
            None,
        );
        return Err(format!(
            "binary upload failed (exit {code}): {}",
            stderr.trim()
        ));
    }

    // Verify SHA-256 (or exact byte length if no sha256 utility exists) on remote host,
    // chmod 0700, atomic rename, then self-check.
    let expected_size = asset.bytes.len();
    let verify_and_install = format!(
        "set -eu; \
         tmp={tmp}; final={final_p}; expected={expected}; \
         if command -v sha256sum >/dev/null 2>&1; then \
           actual=\"$(sha256sum \"$tmp\" | awk '{{print $1}}')\"; \
         elif command -v shasum >/dev/null 2>&1; then \
           actual=\"$(shasum -a 256 \"$tmp\" | awk '{{print $1}}')\"; \
         elif command -v openssl >/dev/null 2>&1; then \
           actual=\"$(openssl dgst -sha256 \"$tmp\" | awk '{{print $NF}}')\"; \
         else \
           actual_size=\"$(wc -c < \"$tmp\" | tr -d ' ')\"; \
           if [ \"$actual_size\" != \"{expected_size}\" ]; then \
             rm -f -- \"$tmp\"; echo \"SIZE_MISMATCH:$actual_size\" >&2; exit 43; \
           fi; \
           actual=\"$expected\"; \
         fi; \
         if [ \"$actual\" != \"$expected\" ]; then \
           rm -f -- \"$tmp\"; echo \"SHA256_MISMATCH:$actual\" >&2; exit 42; \
         fi; \
         chmod 700 -- \"$tmp\"; \
         mv -f -- \"$tmp\" \"$final\"; \
         \"$final\" self-check",
        tmp = shell_quote(&tmp_path),
        final_p = shell_quote(&final_path),
        expected = shell_quote(&asset.sha256),
        expected_size = expected_size,
    );

    let (vcode, vstdout, vstderr) =
        run_remote_exec(connection, known_hosts, &verify_and_install, None)?;
    if vcode != 0 {
        let _ = run_remote_exec(
            connection,
            known_hosts,
            &format!("rm -f -- {}", shell_quote(&tmp_path)),
            None,
        );
        let detail = vstderr.trim();
        if detail.contains("Permission denied") || vcode == 126 {
            return Err(format!(
                "remote directory is not executable (possible noexec mount): {detail}"
            ));
        }
        return Err(format!(
            "remote verification/self-check failed (exit {vcode}): {detail}"
        ));
    }

    let check: SelfCheckOutput = serde_json::from_str(vstdout.trim()).map_err(|err| {
        format!(
            "invalid self-check response from remote helper: {err} (raw: {})",
            vstdout.trim()
        )
    })?;
    if !check.ok || check.protocol_version != asset.protocol_version {
        return Err("remote helper self-check reported incompatible version".to_string());
    }
    Ok(final_path)
}

fn verify_installed_binary(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    binary_path: &str,
) -> Result<SelfCheckOutput, String> {
    let cmd = format!(
        "test -x {p} && {p} self-check",
        p = shell_quote(binary_path)
    );
    let (code, stdout, _) = run_remote_exec(connection, known_hosts, &cmd, None)?;
    if code != 0 {
        return Err("helper not installed or not executable".to_string());
    }
    serde_json::from_str(stdout.trim())
        .map_err(|err| format!("failed to parse helper self-check: {err}"))
}

fn prune_old_versions(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    install_root: &str,
    asset: &HelperBinaryAsset,
) {
    let keep = format!(
        "{}-{}",
        asset.version,
        &asset.sha256[..asset.sha256.len().min(12)]
    );
    let cmd = format!(
        "if [ -d {root} ]; then \
           for d in {root}/*; do \
             b=\"$(basename \"$d\")\"; \
             if [ \"$b\" != {keep} ] && [ \"$b\" != 'run' ] && [ -d \"$d\" ]; then \
               rm -rf -- \"$d\"; \
             fi; \
           done; \
         fi",
        root = shell_quote(install_root),
        keep = shell_quote(&keep),
    );
    let _ = run_remote_exec(connection, known_hosts, &cmd, None);
}

fn run_remote_exec(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    command: &str,
    stdin_payload: Option<&[u8]>,
) -> Result<(i32, String, String), String> {
    match connection.transport_mode {
        SshTransportMode::SystemOpenSsh => {
            run_system_openssh_exec(connection, command, stdin_payload)
        }
        SshTransportMode::Builtin => {
            run_builtin_ssh_exec(connection, known_hosts, command, stdin_payload)
        }
    }
}

fn run_system_openssh_exec(
    connection: &RemoteConnectionRequest,
    command: &str,
    stdin_payload: Option<&[u8]>,
) -> Result<(i32, String, String), String> {
    if stdin_payload.is_none() {
        let out = crate::system_ssh::exec::exec_system_openssh_command(
            connection,
            crate::system_ssh::ControlMasterManager::global(),
            command,
            SHORT_EXEC_TIMEOUT,
            256 * 1024,
            64 * 1024,
            None,
        )?;
        return Ok((out.exit_code, out.stdout, out.stderr));
    }

    let binary = crate::system_ssh::binary::discover_system_ssh()
        .ok_or_else(|| "System OpenSSH client (`ssh`) was not found on this machine".to_string())?;
    let target = crate::system_ssh::args::SystemSshTarget::from_remote_request(connection)?;
    let socket =
        crate::system_ssh::ControlMasterManager::global().socket_path_for(&binary.path, &target);
    let mut args = crate::system_ssh::args::build_ssh_args(
        &target,
        crate::system_ssh::args::SystemSshCommandKind::NonInteractiveExec,
        socket.as_deref(),
        None,
    )?;
    args.push(std::ffi::OsString::from(command));

    let mut child = Command::new(&binary.path)
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("failed to spawn system ssh for helper upload: {err}"))?;

    if let (Some(bytes), Some(mut child_stdin)) = (stdin_payload, child.stdin.take()) {
        let owned = bytes.to_vec();
        std::thread::spawn(move || {
            let _ = child_stdin.write_all(&owned);
            let _ = child_stdin.flush();
        });
    }

    // Drain stdout and stderr concurrently so >64 KiB output/MOTD never blocks the child.
    let stdout_handle = child.stdout.take().map(|out| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = out.take(256 * 1024).read_to_end(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|err| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = err.take(64 * 1024).read_to_end(&mut buf);
            buf
        })
    });

    let deadline = std::time::Instant::now() + UPLOAD_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("timed out uploading remote helper over system OpenSSH".to_string());
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(err) => return Err(format!("failed waiting on system ssh upload: {err}")),
        }
    };

    let stdout_bytes = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr_bytes = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    Ok((
        status.code().unwrap_or(-1),
        String::from_utf8_lossy(&stdout_bytes).into_owned(),
        String::from_utf8_lossy(&stderr_bytes).into_owned(),
    ))
}

fn run_builtin_ssh_exec(
    connection: &RemoteConnectionRequest,
    known_hosts: &Path,
    command: &str,
    stdin_payload: Option<&[u8]>,
) -> Result<(i32, String, String), String> {
    let connected = crate::execution::open_ssh_execution_session(connection, known_hosts)
        .map_err(|err| err.message)?;
    let timeout_ms = if stdin_payload.is_some() {
        UPLOAD_TIMEOUT.as_millis() as u32
    } else {
        SHORT_EXEC_TIMEOUT.as_millis() as u32
    };
    connected.target.set_timeout(timeout_ms);
    let mut channel = connected
        .target
        .channel_session()
        .map_err(|err| format!("failed to open SSH exec channel: {err}"))?;
    crate::execution::start_ssh_exec_channel(&mut channel, command)
        .map_err(|err| format!("failed to execute remote helper command: {err}"))?;

    if let Some(bytes) = stdin_payload {
        channel
            .write_all(bytes)
            .map_err(|err| format!("failed to upload helper bytes over SSH: {err}"))?;
        channel
            .flush()
            .map_err(|err| format!("failed to flush helper upload stream: {err}"))?;
        channel
            .send_eof()
            .map_err(|err| format!("failed to finalize helper upload stream: {err}"))?;
    }

    let mut stdout = Vec::new();
    let _ = channel.read_to_end(&mut stdout);
    let mut stderr = Vec::new();
    let _ = channel.stderr().read_to_end(&mut stderr);
    let _ = channel.wait_close();
    let exit_code = channel.exit_status().unwrap_or(-1);
    Ok((
        exit_code,
        String::from_utf8_lossy(&stdout).into_owned(),
        String::from_utf8_lossy(&stderr).into_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_probe_output_and_excludes_global_tmp_from_install_roots() {
        let subdir = remote_helper_subdir();
        let probe = parse_probe_stdout("Linux\nx86_64\n/home/deploy\n/run/user/1000\n").unwrap();
        assert_eq!(probe.os, "Linux");
        assert_eq!(probe.arch, "x86_64");
        assert_eq!(probe.home, "/home/deploy");
        assert_eq!(probe.xdg_runtime_dir.as_deref(), Some("/run/user/1000"));
        assert_eq!(
            candidate_install_roots(&probe),
            vec![
                format!("/home/deploy/{subdir}"),
                format!("/run/user/1000/{subdir}"),
            ]
        );

        let tmp_probe = parse_probe_stdout("Linux\naarch64\n/root\n/tmp/xdg\n").unwrap();
        assert_eq!(
            candidate_install_roots(&tmp_probe),
            vec![format!("/root/{subdir}")]
        );

        assert!(parse_probe_stdout("Linux\nx86_64\nrelative/path\n").is_err());
    }

    #[test]
    fn builds_deterministic_install_path_and_safe_shell_quoting() {
        let p = install_path_for(
            "/home/dev/.shellspan-server/helper",
            "0.1.0",
            "abcdef0123456789ffff",
        );
        assert_eq!(
            p,
            "/home/dev/.shellspan-server/helper/0.1.0-abcdef012345/shellspan-helper"
        );
        assert_eq!(shell_quote("a'b"), "'a'\"'\"'b'");
    }

    #[test]
    fn connection_key_matches_between_profile_row_and_remote_request() {
        let jump = crate::models::JumpHostConfig {
            host: "bastion.internal".to_string(),
            port: 2222,
            username: "jump".to_string(),
            auth_method: crate::models::AuthMethod::Auto,
            password: None,
            keychain_key_id: None,
            private_key_data: None,
            passphrase: None,
        };
        let profile = crate::models::ProfileRow {
            id: "p1".to_string(),
            name: "Prod".to_string(),
            host: "10.0.1.50".to_string(),
            port: 22,
            username: "deploy".to_string(),
            auth_method: crate::models::ProfileAuthMethod::Auto,
            keychain_key_id: None,
            jump_host_config: Some(serde_json::to_string(&jump).unwrap()),
            transport_mode: SshTransportMode::SystemOpenSsh,
            openssh_alias: Some("corp-prod".to_string()),
            remote_helper_mode: RemoteHelperMode::Enabled,
            organization_json: None,
            created_at: 1,
            updated_at: 1,
        };
        let request = RemoteConnectionRequest {
            host: "10.0.1.50".to_string(),
            port: 22,
            username: "deploy".to_string(),
            auth_method: crate::models::AuthMethod::Auto,
            password: None,
            keychain_key_id: None,
            private_key_data: None,
            passphrase: None,
            identity_files: None,
            jump_host: Some(jump),
            transport_mode: SshTransportMode::SystemOpenSsh,
            openssh_alias: Some("corp-prod".to_string()),
            remote_helper_mode: RemoteHelperMode::Enabled,
        };
        assert_eq!(
            helper_connection_key_from_profile(&profile),
            helper_connection_key(&request)
        );
    }
}
