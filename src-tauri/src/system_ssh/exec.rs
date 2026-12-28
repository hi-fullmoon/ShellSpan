use std::ffi::OsString;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::models::RemoteConnectionRequest;

use super::args::{build_ssh_args, SystemSshCommandKind, SystemSshTarget};
use super::binary::discover_system_ssh;
use super::ControlMasterManager;

pub(crate) struct SystemSshExecOutput {
    pub(crate) stdout: String,
    pub(crate) stderr: String,
    pub(crate) exit_code: i32,
}

pub(crate) fn exec_system_openssh_command(
    request: &RemoteConnectionRequest,
    control_masters: &ControlMasterManager,
    remote_command: &str,
    timeout: Duration,
    max_stdout_bytes: usize,
    max_stderr_bytes: usize,
    cancel_flag: Option<&AtomicBool>,
) -> Result<SystemSshExecOutput, String> {
    if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return Err("system OpenSSH command cancelled".to_string());
    }
    let binary = discover_system_ssh()
        .ok_or_else(|| "System OpenSSH client (`ssh`) was not found on this machine".to_string())?;
    let target = SystemSshTarget::from_remote_request(request)?;
    let control_socket = control_masters.socket_path_for(&binary.path, &target);
    let mut args = build_ssh_args(
        &target,
        SystemSshCommandKind::NonInteractiveExec,
        control_socket.as_deref(),
        None,
    )?;
    args.push(OsString::from(remote_command));

    let mut cmd = Command::new(&binary.path);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("failed to start system OpenSSH command: {error}"))?;

    let mut stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| "system OpenSSH stdout pipe unavailable".to_string())?;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| "system OpenSSH stderr pipe unavailable".to_string())?;

    let stdout_handle =
        std::thread::spawn(move || read_bounded(&mut stdout_pipe, max_stdout_bytes));
    let stderr_handle =
        std::thread::spawn(move || read_bounded(&mut stderr_pipe, max_stderr_bytes));

    let deadline = Instant::now() + timeout;
    let status = loop {
        if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("system OpenSSH command cancelled".to_string());
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("system OpenSSH command timed out".to_string());
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "failed waiting for system OpenSSH command: {error}"
                ));
            }
        }
    };

    let stdout = stdout_handle
        .join()
        .map_err(|_| "system OpenSSH stdout reader panicked".to_string())??;
    let stderr = stderr_handle
        .join()
        .map_err(|_| "system OpenSSH stderr reader panicked".to_string())??;
    let exit_code = status.code().unwrap_or(255);

    if exit_code == 255 {
        return Err(format_transport_stderr(&stderr));
    }

    Ok(SystemSshExecOutput {
        stdout,
        stderr,
        exit_code,
    })
}

fn read_bounded(reader: &mut impl Read, limit: usize) -> Result<String, String> {
    let mut bytes = Vec::new();
    reader
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("failed to read system OpenSSH output: {error}"))?;
    if bytes.len() > limit {
        return Err("remote command output exceeded the safety limit".to_string());
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub(crate) fn format_transport_stderr(stderr: &str) -> String {
    let lower = stderr.to_ascii_lowercase();
    let detail = stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with("@@@@"))
        .unwrap_or("system OpenSSH connection failed");
    if lower.contains("permission denied")
        || lower.contains("confirm user presence")
        || lower.contains("enter pin")
    {
        format!(
            "System OpenSSH authentication requires interactive verification (MFA/password/hardware key). Open a terminal to this host first to establish an authenticated ControlMaster session ({detail})"
        )
    } else if lower.contains("remote host identification has changed") {
        format!("Remote host key changed; verify ~/.ssh/known_hosts before connecting ({detail})")
    } else if lower.contains("host key verification failed") {
        format!(
            "Host key is not yet trusted in ~/.ssh/known_hosts; open a terminal to this host first to confirm its fingerprint ({detail})"
        )
    } else {
        detail.chars().take(240).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_interactive_mfa_and_host_key_errors_clearly() {
        let mfa = format_transport_stderr("Permission denied (keyboard-interactive).");
        assert!(mfa.contains("ControlMaster"));

        let changed = format_transport_stderr(
            "@@@@@@@@@@@@@@@@@@@@\nWARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\n",
        );
        assert!(changed.contains("known_hosts"));

        let unknown = format_transport_stderr("Host key verification failed.");
        assert!(unknown.contains("fingerprint"));
    }
}
