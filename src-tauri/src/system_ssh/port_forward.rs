use std::ffi::OsString;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::models::{PortForwardConfig, PortForwardKind, RemoteConnectionRequest};

use super::args::{validate_ssh_host, SystemSshTarget};
use super::binary::discover_system_ssh;
use super::exec::format_transport_stderr;
use super::ControlMasterManager;

const FORWARD_STARTUP_GRACE: Duration = Duration::from_millis(450);
const CONTROL_FORWARD_TIMEOUT: Duration = Duration::from_secs(15);
const CONTROL_CANCEL_TIMEOUT: Duration = Duration::from_secs(5);
const MASTER_POLL_INTERVAL: Duration = Duration::from_secs(1);

fn format_bind_host(host: &str) -> Result<String, String> {
    let trimmed = validate_ssh_host(host)?;
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        Ok(format!("[{trimmed}]"))
    } else {
        Ok(trimmed.to_string())
    }
}

fn push_forward_spec_args(
    args: &mut Vec<OsString>,
    config: &PortForwardConfig,
) -> Result<(), String> {
    match config.kind {
        PortForwardKind::Local => {
            let remote_host = format_bind_host(&config.remote_host)?;
            args.push(OsString::from("-L"));
            args.push(OsString::from(format!(
                "127.0.0.1:{}:{remote_host}:{}",
                config.local_port, config.remote_port
            )));
        }
        PortForwardKind::Remote => {
            let remote_host = format_bind_host(&config.remote_host)?;
            args.push(OsString::from("-R"));
            args.push(OsString::from(format!(
                "{remote_host}:{}:127.0.0.1:{}",
                config.remote_port, config.local_port
            )));
        }
        PortForwardKind::Dynamic => {
            args.push(OsString::from("-D"));
            args.push(OsString::from(format!("127.0.0.1:{}", config.local_port)));
        }
    }
    Ok(())
}

pub(crate) fn build_control_forward_args(
    target: &SystemSshTarget,
    config: &PortForwardConfig,
    control_path: &Path,
    action: &str,
) -> Result<Vec<OsString>, String> {
    let mut args = vec![
        OsString::from("-O"),
        OsString::from(action),
        OsString::from("-o"),
    ];
    let mut opt = OsString::from("ControlPath=");
    opt.push(control_path.as_os_str());
    args.push(opt);
    push_forward_spec_args(&mut args, config)?;
    args.push(OsString::from("--"));
    args.push(OsString::from(target.destination_arg()));
    Ok(args)
}

pub(crate) fn build_port_forward_args(
    target: &SystemSshTarget,
    config: &PortForwardConfig,
) -> Result<Vec<OsString>, String> {
    let mut args = vec![
        OsString::from("-N"),
        OsString::from("-T"),
        OsString::from("-o"),
        OsString::from("BatchMode=yes"),
        OsString::from("-o"),
        OsString::from("ExitOnForwardFailure=yes"),
        OsString::from("-o"),
        OsString::from("ControlMaster=no"),
        OsString::from("-o"),
        OsString::from("ControlPath=none"),
        OsString::from("-o"),
        OsString::from("ForkAfterAuthentication=no"),
        OsString::from("-o"),
        OsString::from("ServerAliveInterval=20"),
        OsString::from("-o"),
        OsString::from("ServerAliveCountMax=3"),
        OsString::from("-o"),
        OsString::from("ConnectTimeout=15"),
    ];

    push_forward_spec_args(&mut args, config)?;

    if let SystemSshTarget::Direct {
        port,
        username,
        identity_files,
        jump_host,
        ..
    } = target
    {
        args.push(OsString::from("-p"));
        args.push(OsString::from(port.to_string()));
        args.push(OsString::from("-l"));
        args.push(OsString::from(username));
        for identity in identity_files {
            args.push(OsString::from("-i"));
            args.push(OsString::from(identity));
        }
        if let Some(jump) = jump_host {
            let jump_host_formatted = if jump.host.contains(':') && !jump.host.starts_with('[') {
                format!("[{}]", jump.host)
            } else {
                jump.host.clone()
            };
            let spec = if jump.port == 22 {
                format!("{}@{jump_host_formatted}", jump.username)
            } else {
                format!("{}@{jump_host_formatted}:{}", jump.username, jump.port)
            };
            args.push(OsString::from("-J"));
            args.push(OsString::from(spec));
        }
    }

    args.push(OsString::from("--"));
    args.push(OsString::from(target.destination_arg()));
    Ok(args)
}

fn format_port_forward_stderr(config: &PortForwardConfig, stderr: &str) -> String {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("address already in use")
        || lower.contains("cannot listen to port")
        || lower.contains("could not request local forwarding")
        || lower.contains("remote port forwarding failed")
        || lower.contains("port forwarding failed")
    {
        return format!(
            "port {} is already in use or could not be bound: {}",
            config.local_port,
            stderr.lines().next().unwrap_or("address already in use")
        );
    }
    format_transport_stderr(stderr)
}

fn run_control_forward_command(
    binary_path: &Path,
    args: &[OsString],
    timeout: Duration,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(), String> {
    let mut cmd = Command::new(binary_path);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("failed to launch system OpenSSH control command: {error}"))?;
    let mut stderr_pipe = child.stderr.take();
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(pipe) = stderr_pipe.take() {
            let _ = pipe.take(8192).read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    let deadline = Instant::now() + timeout;
    let exit_status = loop {
        if cancel_flag.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stderr_handle.join();
            return Ok(());
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stderr_handle.join();
                return Err("system OpenSSH control command timed out".to_string());
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stderr_handle.join();
                return Err(format!("system OpenSSH control command failed: {error}"));
            }
        }
    };

    let stderr = stderr_handle.join().unwrap_or_default();
    if exit_status.success() {
        Ok(())
    } else {
        Err(stderr)
    }
}

pub(crate) fn run_system_openssh_port_forward(
    connection: &RemoteConnectionRequest,
    config: &PortForwardConfig,
    control_masters: &ControlMasterManager,
    cancel_flag: &AtomicBool,
    on_running: impl FnOnce(),
) -> Result<(), String> {
    if cancel_flag.load(Ordering::SeqCst) {
        return Ok(());
    }
    let binary = discover_system_ssh()
        .ok_or_else(|| "System OpenSSH client (`ssh`) was not found on this machine".to_string())?;
    let target = SystemSshTarget::from_remote_request(connection)?;
    let control_socket = control_masters.socket_path_for(&binary.path, &target);

    // When an authenticated ControlMaster is already alive, register and cancel
    // the forward over its multiplexing protocol (`-O forward` / `-O cancel`).
    // Running `ssh -N -L` against an existing ControlMaster exits 0 immediately
    // after delegating the forward to the master, which would otherwise look
    // like an immediate exit and leak the forward.
    if let Some(socket) = control_socket
        .as_deref()
        .filter(|sock| control_masters.is_master_alive(&binary.path, &target, sock))
    {
        let forward_args = build_control_forward_args(&target, config, socket, "forward")?;
        if let Err(stderr) = run_control_forward_command(
            &binary.path,
            &forward_args,
            CONTROL_FORWARD_TIMEOUT,
            Some(cancel_flag),
        ) {
            if cancel_flag.load(Ordering::SeqCst) {
                if let Ok(cancel_args) =
                    build_control_forward_args(&target, config, socket, "cancel")
                {
                    let _ = run_control_forward_command(
                        &binary.path,
                        &cancel_args,
                        CONTROL_CANCEL_TIMEOUT,
                        None,
                    );
                }
                return Ok(());
            }
            return Err(format_port_forward_stderr(config, &stderr));
        }

        if cancel_flag.load(Ordering::SeqCst) {
            if let Ok(cancel_args) = build_control_forward_args(&target, config, socket, "cancel") {
                let _ = run_control_forward_command(
                    &binary.path,
                    &cancel_args,
                    CONTROL_CANCEL_TIMEOUT,
                    None,
                );
            }
            return Ok(());
        }

        on_running();

        let mut last_check = Instant::now();
        loop {
            if cancel_flag.load(Ordering::SeqCst) {
                if let Ok(cancel_args) =
                    build_control_forward_args(&target, config, socket, "cancel")
                {
                    let _ = run_control_forward_command(
                        &binary.path,
                        &cancel_args,
                        CONTROL_CANCEL_TIMEOUT,
                        None,
                    );
                }
                return Ok(());
            }
            if last_check.elapsed() >= MASTER_POLL_INTERVAL {
                last_check = Instant::now();
                if !control_masters.is_master_alive(&binary.path, &target, socket) {
                    if cancel_flag.load(Ordering::SeqCst) {
                        return Ok(());
                    }
                    return Err("OpenSSH ControlMaster connection closed".to_string());
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    let args = build_port_forward_args(&target, config)?;

    let mut cmd = Command::new(&binary.path);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("failed to launch system OpenSSH port forward: {error}"))?;
    let mut stderr_pipe = child.stderr.take();
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(pipe) = stderr_pipe.take() {
            let _ = pipe.take(8192).read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    let started = Instant::now();
    let mut running_reported = false;
    let mut on_running = Some(on_running);

    let exit_status = loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stderr_handle.join();
            return Ok(());
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if !running_reported && started.elapsed() >= FORWARD_STARTUP_GRACE {
                    running_reported = true;
                    if let Some(cb) = on_running.take() {
                        cb();
                    }
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stderr_handle.join();
                return Err(format!("system OpenSSH port forward failed: {error}"));
            }
        }
    };

    let stderr = stderr_handle.join().unwrap_or_default();
    if cancel_flag.load(Ordering::SeqCst) {
        return Ok(());
    }
    if exit_status.success() {
        if !running_reported {
            return Err(if stderr.trim().is_empty() {
                "system OpenSSH port forward exited before becoming active".to_string()
            } else {
                format_transport_stderr(&stderr)
            });
        }
        return Ok(());
    }

    Err(format_port_forward_stderr(config, &stderr))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn builds_local_remote_and_dynamic_port_forward_args_with_exit_on_failure() {
        let target = SystemSshTarget::Alias("corp-bastion".to_string());

        let local = PortForwardConfig {
            id: "f1".into(),
            name: "Web".into(),
            kind: PortForwardKind::Local,
            local_port: 13000,
            remote_host: "127.0.0.1".into(),
            remote_port: 3000,
        };
        let local_args: Vec<String> = build_port_forward_args(&target, &local)
            .unwrap()
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(local_args.contains(&"-N".to_string()));
        assert!(local_args.contains(&"ExitOnForwardFailure=yes".to_string()));
        assert!(local_args.contains(&"ControlMaster=no".to_string()));
        assert!(local_args.contains(&"ControlPath=none".to_string()));
        assert!(local_args.contains(&"ForkAfterAuthentication=no".to_string()));
        assert!(local_args.contains(&"127.0.0.1:13000:127.0.0.1:3000".to_string()));

        let remote = PortForwardConfig {
            id: "f2".into(),
            name: "Callback".into(),
            kind: PortForwardKind::Remote,
            local_port: 8080,
            remote_host: "127.0.0.1".into(),
            remote_port: 18080,
        };
        let remote_args: Vec<String> = build_port_forward_args(&target, &remote)
            .unwrap()
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(remote_args.contains(&"127.0.0.1:18080:127.0.0.1:8080".to_string()));

        let dynamic = PortForwardConfig {
            id: "f3".into(),
            name: "Socks".into(),
            kind: PortForwardKind::Dynamic,
            local_port: 1080,
            remote_host: String::new(),
            remote_port: 0,
        };
        let dynamic_args: Vec<String> = build_port_forward_args(&target, &dynamic)
            .unwrap()
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(dynamic_args.contains(&"-D".to_string()));
        assert!(dynamic_args.contains(&"127.0.0.1:1080".to_string()));
    }

    #[test]
    fn builds_control_master_forward_and_cancel_args() {
        let target = SystemSshTarget::Alias("corp-bastion".to_string());
        let socket = PathBuf::from("/tmp/ss-cm-1000/abcd.sock");
        let local = PortForwardConfig {
            id: "f1".into(),
            name: "Web".into(),
            kind: PortForwardKind::Local,
            local_port: 42263,
            remote_host: "127.0.0.1".into(),
            remote_port: 42263,
        };

        let forward_args: Vec<String> =
            build_control_forward_args(&target, &local, &socket, "forward")
                .unwrap()
                .into_iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
        assert_eq!(
            forward_args,
            vec![
                "-O",
                "forward",
                "-o",
                "ControlPath=/tmp/ss-cm-1000/abcd.sock",
                "-L",
                "127.0.0.1:42263:127.0.0.1:42263",
                "--",
                "corp-bastion",
            ]
        );

        let cancel_args: Vec<String> =
            build_control_forward_args(&target, &local, &socket, "cancel")
                .unwrap()
                .into_iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
        assert_eq!(cancel_args[0], "-O");
        assert_eq!(cancel_args[1], "cancel");
        assert!(cancel_args.contains(&"127.0.0.1:42263:127.0.0.1:42263".to_string()));
    }

    #[test]
    fn rejects_injected_remote_host_in_port_forward() {
        let target = SystemSshTarget::Alias("corp-bastion".to_string());
        let bad = PortForwardConfig {
            id: "f-bad".into(),
            name: "Bad".into(),
            kind: PortForwardKind::Local,
            local_port: 9000,
            remote_host: "-oProxyCommand=evil".into(),
            remote_port: 80,
        };
        assert!(build_port_forward_args(&target, &bad).is_err());
        assert!(
            build_control_forward_args(&target, &bad, Path::new("/tmp/s.sock"), "forward").is_err()
        );
    }
}
