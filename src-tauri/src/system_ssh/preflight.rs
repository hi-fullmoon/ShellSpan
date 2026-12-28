use std::collections::HashMap;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::models::{
    ConnectionPreflightResult, ConnectionPreflightStatus, ConnectionPreflightStep,
    ConnectionPreflightStepId, ConnectionPreflightStepStatus, RemoteConnectionRequest,
};

use super::args::{build_ssh_args, SystemSshCommandKind, SystemSshTarget};
use super::binary::discover_system_ssh;
use super::ControlMasterManager;

const CONFIG_DUMP_TIMEOUT: Duration = Duration::from_secs(5);
const BATCH_PROBE_TIMEOUT: Duration = Duration::from_secs(20);

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn step(
    id: ConnectionPreflightStepId,
    status: ConnectionPreflightStepStatus,
    detail: impl Into<String>,
    host: Option<String>,
    port: Option<u16>,
) -> ConnectionPreflightStep {
    ConnectionPreflightStep {
        id,
        status,
        detail: detail.into(),
        host,
        port,
        fingerprint: None,
        trustable: false,
    }
}

pub(crate) fn preflight_system_openssh(
    request: RemoteConnectionRequest,
    operation_id: String,
    control_masters: &ControlMasterManager,
    cancel_flag: &AtomicBool,
) -> ConnectionPreflightResult {
    let mut steps = Vec::new();
    let display_host = request
        .openssh_alias
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&request.host)
        .to_string();
    let display_port = Some(request.port);

    if cancel_flag.load(Ordering::SeqCst) {
        return ConnectionPreflightResult {
            operation_id,
            status: ConnectionPreflightStatus::Cancelled,
            checked_at: now_millis(),
            steps,
        };
    }

    let Some(binary) = discover_system_ssh() else {
        steps.push(step(
            ConnectionPreflightStepId::Tcp,
            ConnectionPreflightStepStatus::Failed,
            "System OpenSSH client (`ssh`) was not found on this machine.",
            Some(display_host),
            display_port,
        ));
        return ConnectionPreflightResult {
            operation_id,
            status: ConnectionPreflightStatus::Failed,
            checked_at: now_millis(),
            steps,
        };
    };

    let target = match SystemSshTarget::from_remote_request(&request) {
        Ok(target) => target,
        Err(error) => {
            steps.push(step(
                ConnectionPreflightStepId::Dns,
                ConnectionPreflightStepStatus::Failed,
                error,
                Some(display_host),
                display_port,
            ));
            return ConnectionPreflightResult {
                operation_id,
                status: ConnectionPreflightStatus::Failed,
                checked_at: now_millis(),
                steps,
            };
        }
    };

    let config_args = match build_ssh_args(&target, SystemSshCommandKind::ConfigDump, None, None) {
        Ok(args) => args,
        Err(error) => {
            steps.push(step(
                ConnectionPreflightStepId::Dns,
                ConnectionPreflightStepStatus::Failed,
                error,
                Some(display_host),
                display_port,
            ));
            return ConnectionPreflightResult {
                operation_id,
                status: ConnectionPreflightStatus::Failed,
                checked_at: now_millis(),
                steps,
            };
        }
    };

    let dump_output =
        match run_bounded_ssh(&binary.path, &config_args, CONFIG_DUMP_TIMEOUT, cancel_flag) {
            BoundedRun::Cancelled => {
                return ConnectionPreflightResult {
                    operation_id,
                    status: ConnectionPreflightStatus::Cancelled,
                    checked_at: now_millis(),
                    steps,
                };
            }
            BoundedRun::TimedOut => {
                steps.push(step(
                    ConnectionPreflightStepId::Dns,
                    ConnectionPreflightStepStatus::Failed,
                    "OpenSSH configuration evaluation (`ssh -G`) timed out.",
                    Some(display_host),
                    display_port,
                ));
                return ConnectionPreflightResult {
                    operation_id,
                    status: ConnectionPreflightStatus::Failed,
                    checked_at: now_millis(),
                    steps,
                };
            }
            BoundedRun::FailedToSpawn(error) => {
                steps.push(step(
                    ConnectionPreflightStepId::Tcp,
                    ConnectionPreflightStepStatus::Failed,
                    format!("Failed to launch system OpenSSH: {error}"),
                    Some(display_host),
                    display_port,
                ));
                return ConnectionPreflightResult {
                    operation_id,
                    status: ConnectionPreflightStatus::Failed,
                    checked_at: now_millis(),
                    steps,
                };
            }
            BoundedRun::Completed {
                success: false,
                stderr,
                ..
            } => {
                let reason = first_meaningful_line(&stderr)
                    .unwrap_or_else(|| "OpenSSH rejected the host configuration.".to_string());
                steps.push(step(
                    ConnectionPreflightStepId::Dns,
                    ConnectionPreflightStepStatus::Failed,
                    reason,
                    Some(display_host),
                    display_port,
                ));
                return ConnectionPreflightResult {
                    operation_id,
                    status: ConnectionPreflightStatus::Failed,
                    checked_at: now_millis(),
                    steps,
                };
            }
            BoundedRun::Completed {
                success: true,
                stdout,
                ..
            } => parse_ssh_config_dump(&stdout),
        };

    let effective_host = dump_output
        .get("hostname")
        .cloned()
        .unwrap_or_else(|| display_host.clone());
    let effective_port = dump_output
        .get("port")
        .and_then(|p| p.parse::<u16>().ok())
        .or(display_port);
    let proxy_note = dump_output
        .get("proxycommand")
        .filter(|v| !v.eq_ignore_ascii_case("none"))
        .map(|_| " via ProxyCommand")
        .or_else(|| {
            dump_output
                .get("proxyjump")
                .filter(|v| !v.eq_ignore_ascii_case("none"))
                .map(|_| " via ProxyJump")
        })
        .unwrap_or("");

    steps.push(step(
        ConnectionPreflightStepId::Dns,
        ConnectionPreflightStepStatus::Passed,
        format!(
            "OpenSSH resolved target {effective_host}:{}{proxy_note}",
            effective_port.unwrap_or(22)
        ),
        Some(effective_host.clone()),
        effective_port,
    ));

    let control_socket = control_masters.socket_path_for(&binary.path, &target);
    if let Some(socket_path) = control_socket.as_deref() {
        if control_masters.is_master_alive(&binary.path, &target, socket_path) {
            steps.push(step(
                ConnectionPreflightStepId::Tcp,
                ConnectionPreflightStepStatus::Passed,
                "Active OpenSSH ControlMaster connection is alive.",
                Some(effective_host.clone()),
                effective_port,
            ));
            steps.push(step(
                ConnectionPreflightStepId::HostKey,
                ConnectionPreflightStepStatus::Passed,
                "Verified by active OpenSSH ControlMaster session.",
                Some(effective_host.clone()),
                effective_port,
            ));
            steps.push(step(
                ConnectionPreflightStepId::Authentication,
                ConnectionPreflightStepStatus::Passed,
                "Reusing authenticated OpenSSH ControlMaster session.",
                Some(effective_host),
                effective_port,
            ));
            return ConnectionPreflightResult {
                operation_id,
                status: ConnectionPreflightStatus::Passed,
                checked_at: now_millis(),
                steps,
            };
        }
    }

    let probe_args = match build_ssh_args(
        &target,
        SystemSshCommandKind::PreflightBatchProbe,
        control_socket.as_deref(),
        None,
    ) {
        Ok(args) => args,
        Err(error) => {
            steps.push(step(
                ConnectionPreflightStepId::Tcp,
                ConnectionPreflightStepStatus::Failed,
                error,
                Some(effective_host),
                effective_port,
            ));
            return ConnectionPreflightResult {
                operation_id,
                status: ConnectionPreflightStatus::Failed,
                checked_at: now_millis(),
                steps,
            };
        }
    };

    match run_bounded_ssh(&binary.path, &probe_args, BATCH_PROBE_TIMEOUT, cancel_flag) {
        BoundedRun::Cancelled => ConnectionPreflightResult {
            operation_id,
            status: ConnectionPreflightStatus::Cancelled,
            checked_at: now_millis(),
            steps,
        },
        BoundedRun::TimedOut => {
            steps.push(step(
                ConnectionPreflightStepId::Tcp,
                ConnectionPreflightStepStatus::Failed,
                "OpenSSH connection probe timed out.",
                Some(effective_host),
                effective_port,
            ));
            ConnectionPreflightResult {
                operation_id,
                status: ConnectionPreflightStatus::Failed,
                checked_at: now_millis(),
                steps,
            }
        }
        BoundedRun::FailedToSpawn(error) => {
            steps.push(step(
                ConnectionPreflightStepId::Tcp,
                ConnectionPreflightStepStatus::Failed,
                format!("Failed to start OpenSSH probe: {error}"),
                Some(effective_host),
                effective_port,
            ));
            ConnectionPreflightResult {
                operation_id,
                status: ConnectionPreflightStatus::Failed,
                checked_at: now_millis(),
                steps,
            }
        }
        BoundedRun::Completed { success: true, .. } => {
            steps.push(step(
                ConnectionPreflightStepId::Tcp,
                ConnectionPreflightStepStatus::Passed,
                "OpenSSH transport connected.",
                Some(effective_host.clone()),
                effective_port,
            ));
            steps.push(step(
                ConnectionPreflightStepId::HostKey,
                ConnectionPreflightStepStatus::Passed,
                "Host key accepted by OpenSSH known_hosts.",
                Some(effective_host.clone()),
                effective_port,
            ));
            steps.push(step(
                ConnectionPreflightStepId::Authentication,
                ConnectionPreflightStepStatus::Passed,
                "Non-interactive OpenSSH authentication succeeded.",
                Some(effective_host),
                effective_port,
            ));
            ConnectionPreflightResult {
                operation_id,
                status: ConnectionPreflightStatus::Passed,
                checked_at: now_millis(),
                steps,
            }
        }
        BoundedRun::Completed {
            success: false,
            stderr,
            ..
        } => classify_probe_failure(operation_id, steps, effective_host, effective_port, &stderr),
    }
}

fn classify_probe_failure(
    operation_id: String,
    mut steps: Vec<ConnectionPreflightStep>,
    host: String,
    port: Option<u16>,
    stderr: &str,
) -> ConnectionPreflightResult {
    let lower = stderr.to_ascii_lowercase();
    let detail = first_meaningful_line(stderr)
        .unwrap_or_else(|| "OpenSSH connection probe failed.".to_string());

    if lower.contains("could not resolve hostname") || lower.contains("nodename nor servname") {
        steps.push(step(
            ConnectionPreflightStepId::Dns,
            ConnectionPreflightStepStatus::Failed,
            detail,
            Some(host),
            port,
        ));
        return ConnectionPreflightResult {
            operation_id,
            status: ConnectionPreflightStatus::Failed,
            checked_at: now_millis(),
            steps,
        };
    }

    if lower.contains("remote host identification has changed") || lower.contains("offending") {
        steps.push(step(
            ConnectionPreflightStepId::Tcp,
            ConnectionPreflightStepStatus::Passed,
            "OpenSSH transport reached the server.",
            Some(host.clone()),
            port,
        ));
        steps.push(step(
            ConnectionPreflightStepId::HostKey,
            ConnectionPreflightStepStatus::Failed,
            "Remote host key changed; verify ~/.ssh/known_hosts before connecting.",
            Some(host),
            port,
        ));
        return ConnectionPreflightResult {
            operation_id,
            status: ConnectionPreflightStatus::Failed,
            checked_at: now_millis(),
            steps,
        };
    }

    if lower.contains("host key verification failed") {
        steps.push(step(
            ConnectionPreflightStepId::Tcp,
            ConnectionPreflightStepStatus::Passed,
            "OpenSSH transport reached the server.",
            Some(host.clone()),
            port,
        ));
        steps.push(step(
            ConnectionPreflightStepId::HostKey,
            ConnectionPreflightStepStatus::Warning,
            "Host key is not yet in ~/.ssh/known_hosts; open the terminal to review and confirm the fingerprint.",
            Some(host),
            port,
        ));
        return ConnectionPreflightResult {
            operation_id,
            status: ConnectionPreflightStatus::Attention,
            checked_at: now_millis(),
            steps,
        };
    }

    if lower.contains("permission denied")
        || lower.contains("authentication failed")
        || lower.contains("confirm user presence")
        || lower.contains("enter pin")
        || lower.contains("too many authentication failures")
    {
        steps.push(step(
            ConnectionPreflightStepId::Tcp,
            ConnectionPreflightStepStatus::Passed,
            "OpenSSH transport connected.",
            Some(host.clone()),
            port,
        ));
        steps.push(step(
            ConnectionPreflightStepId::HostKey,
            ConnectionPreflightStepStatus::Passed,
            "Host key accepted by OpenSSH.",
            Some(host.clone()),
            port,
        ));
        steps.push(step(
            ConnectionPreflightStepId::Authentication,
            ConnectionPreflightStepStatus::Warning,
            format!(
                "Interactive authentication, MFA, or hardware key confirmation is required when opening the terminal ({detail})."
            ),
            Some(host),
            port,
        ));
        return ConnectionPreflightResult {
            operation_id,
            status: ConnectionPreflightStatus::Attention,
            checked_at: now_millis(),
            steps,
        };
    }

    steps.push(step(
        ConnectionPreflightStepId::Tcp,
        ConnectionPreflightStepStatus::Failed,
        detail,
        Some(host),
        port,
    ));
    ConnectionPreflightResult {
        operation_id,
        status: ConnectionPreflightStatus::Failed,
        checked_at: now_millis(),
        steps,
    }
}

enum BoundedRun {
    Completed {
        success: bool,
        stdout: String,
        stderr: String,
    },
    Cancelled,
    TimedOut,
    FailedToSpawn(String),
}

fn run_bounded_ssh(
    binary: &Path,
    args: &[std::ffi::OsString],
    timeout: Duration,
    cancel_flag: &AtomicBool,
) -> BoundedRun {
    let mut cmd = Command::new(binary);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => return BoundedRun::FailedToSpawn(error.to_string()),
    };
    let deadline = Instant::now() + timeout;
    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return BoundedRun::Cancelled;
        }
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(30));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return BoundedRun::TimedOut;
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return BoundedRun::FailedToSpawn(error.to_string());
            }
        }
    }
    match child.wait_with_output() {
        Ok(output) => BoundedRun::Completed {
            success: output.status.success(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        },
        Err(error) => BoundedRun::FailedToSpawn(error.to_string()),
    }
}

fn parse_ssh_config_dump(stdout: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some((key, value)) = trimmed.split_once(char::is_whitespace) {
            let key = key.to_ascii_lowercase();
            let value = value.trim();
            if !value.is_empty() {
                map.entry(key).or_insert_with(|| value.to_string());
            }
        }
    }
    map
}

fn first_meaningful_line(stderr: &str) -> Option<String> {
    stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with("@@@@"))
        .map(|line| line.chars().take(240).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_host_key_mismatch_as_failed() {
        let result = classify_probe_failure(
            "op-1".into(),
            Vec::new(),
            "prod.example.com".into(),
            Some(22),
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n\
             @    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n\
             Host key verification failed.\n",
        );
        assert_eq!(result.status, ConnectionPreflightStatus::Failed);
        assert!(result.steps.iter().any(|s| {
            s.id == ConnectionPreflightStepId::HostKey
                && s.status == ConnectionPreflightStepStatus::Failed
        }));
    }

    #[test]
    fn classifies_unknown_host_key_as_attention() {
        let result = classify_probe_failure(
            "op-2".into(),
            Vec::new(),
            "new.example.com".into(),
            Some(22),
            "Host key verification failed.\n",
        );
        assert_eq!(result.status, ConnectionPreflightStatus::Attention);
        assert!(result.steps.iter().any(|s| {
            s.id == ConnectionPreflightStepId::HostKey
                && s.status == ConnectionPreflightStepStatus::Warning
        }));
    }

    #[test]
    fn classifies_interactive_auth_required_as_attention() {
        let result = classify_probe_failure(
            "op-3".into(),
            Vec::new(),
            "mfa.example.com".into(),
            Some(22),
            "Permission denied (keyboard-interactive).\n",
        );
        assert_eq!(result.status, ConnectionPreflightStatus::Attention);
        assert!(result.steps.iter().any(|s| {
            s.id == ConnectionPreflightStepId::Authentication
                && s.status == ConnectionPreflightStepStatus::Warning
        }));
    }
}
