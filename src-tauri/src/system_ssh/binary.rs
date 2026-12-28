use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SystemSshBinary {
    pub(crate) path: PathBuf,
    pub(crate) version: Option<String>,
}

pub(crate) fn supports_control_master() -> bool {
    cfg!(unix)
}

pub(crate) fn discover_system_ssh() -> Option<SystemSshBinary> {
    discover_system_ssh_with_override(std::env::var_os("SHELLSPAN_SYSTEM_SSH_PATH"))
}

pub(crate) fn discover_system_ssh_with_override(
    env_override: Option<std::ffi::OsString>,
) -> Option<SystemSshBinary> {
    if let Some(raw) = env_override {
        let candidate = PathBuf::from(raw);
        if is_usable_executable(&candidate) {
            let version = probe_ssh_version(&candidate);
            return Some(SystemSshBinary {
                path: candidate,
                version,
            });
        }
        return None;
    }

    for candidate in platform_ssh_candidates() {
        if is_usable_executable(&candidate) {
            let version = probe_ssh_version(&candidate);
            return Some(SystemSshBinary {
                path: candidate,
                version,
            });
        }
    }

    find_in_path(platform_ssh_name()).map(|path| {
        let version = probe_ssh_version(&path);
        SystemSshBinary { path, version }
    })
}

fn platform_ssh_name() -> &'static str {
    if cfg!(windows) {
        "ssh.exe"
    } else {
        "ssh"
    }
}

fn platform_ssh_candidates() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let mut candidates = Vec::new();
        if let Some(windir) = std::env::var_os("WINDIR") {
            candidates.push(
                PathBuf::from(windir)
                    .join("System32")
                    .join("OpenSSH")
                    .join("ssh.exe"),
            );
        }
        if let Some(program_files) = std::env::var_os("ProgramFiles") {
            candidates.push(PathBuf::from(program_files).join("OpenSSH").join("ssh.exe"));
        }
        candidates
    }
    #[cfg(not(windows))]
    {
        vec![
            PathBuf::from("/usr/bin/ssh"),
            PathBuf::from("/usr/local/bin/ssh"),
            PathBuf::from("/opt/homebrew/bin/ssh"),
        ]
    }
}

fn find_in_path(binary_name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary_name);
        if is_usable_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_usable_executable(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub(crate) fn probe_ssh_version(path: &Path) -> Option<String> {
    let mut cmd = Command::new(path);
    cmd.arg("-V")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().ok()?;
    let deadline = Instant::now() + VERSION_PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let output = child.wait_with_output().ok()?;
    let combined = if !output.stderr.is_empty() {
        String::from_utf8_lossy(&output.stderr)
    } else {
        String::from_utf8_lossy(&output.stdout)
    };
    combined
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(128).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn override_rejects_missing_binary_without_falling_back() {
        let missing = std::ffi::OsString::from("/nonexistent/shellspan-missing-ssh-binary");
        assert!(discover_system_ssh_with_override(Some(missing)).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn discovers_unix_ssh_and_reports_control_master_support() {
        assert!(supports_control_master());
        let binary = discover_system_ssh().expect("macOS/Linux host should have system ssh");
        assert!(binary.path.is_file());
        assert!(binary
            .version
            .as_deref()
            .is_some_and(|v| !v.trim().is_empty()));
    }
}
