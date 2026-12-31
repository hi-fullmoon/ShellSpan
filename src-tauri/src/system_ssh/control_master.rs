#[cfg(unix)]
use std::collections::HashMap;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::{Command, Stdio};
use std::sync::OnceLock;
#[cfg(unix)]
use std::sync::{Arc, Mutex};
#[cfg(unix)]
use std::time::{Duration, Instant};

#[cfg(unix)]
use sha2::{Digest, Sha256};

use super::args::SystemSshTarget;

#[cfg(unix)]
const MAX_UNIX_SOCKET_PATH_BYTES: usize = 92;
#[cfg(unix)]
const CONTROL_COMMAND_TIMEOUT: Duration = Duration::from_secs(2);

#[cfg(unix)]
#[derive(Debug, Clone)]
struct TrackedMaster {
    binary_path: PathBuf,
    destination: String,
    socket_path: PathBuf,
}

#[derive(Default, Clone)]
pub(crate) struct ControlMasterManager {
    #[cfg(unix)]
    tracked: Arc<Mutex<HashMap<String, TrackedMaster>>>,
}

static GLOBAL_CONTROL_MASTERS: OnceLock<ControlMasterManager> = OnceLock::new();

impl ControlMasterManager {
    pub(crate) fn global() -> &'static Self {
        GLOBAL_CONTROL_MASTERS.get_or_init(Self::default)
    }
    pub(crate) fn socket_path_for(
        &self,
        binary_path: &Path,
        target: &SystemSshTarget,
    ) -> Option<PathBuf> {
        #[cfg(not(unix))]
        {
            let _ = (binary_path, target);
            None
        }
        #[cfg(unix)]
        {
            let dir = ensure_control_socket_dir().ok()?;
            let key = target.control_key();
            let digest = Sha256::digest(key.as_bytes());
            let short_hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
            let socket_path = dir.join(format!("{short_hex}.sock"));
            if socket_path.to_string_lossy().len() > MAX_UNIX_SOCKET_PATH_BYTES {
                return None;
            }
            if let Ok(mut guard) = self.tracked.lock() {
                guard.insert(
                    key,
                    TrackedMaster {
                        binary_path: binary_path.to_path_buf(),
                        destination: target.destination_arg(),
                        socket_path: socket_path.clone(),
                    },
                );
            }
            Some(socket_path)
        }
    }

    pub(crate) fn is_master_alive(
        &self,
        binary_path: &Path,
        target: &SystemSshTarget,
        socket_path: &Path,
    ) -> bool {
        #[cfg(not(unix))]
        {
            let _ = (binary_path, target, socket_path);
            false
        }
        #[cfg(unix)]
        {
            if !socket_path.exists() {
                return false;
            }
            run_control_command(binary_path, socket_path, "check", &target.destination_arg())
        }
    }

    pub(crate) fn close_master(
        &self,
        binary_path: &Path,
        target: &SystemSshTarget,
        socket_path: &Path,
    ) {
        #[cfg(not(unix))]
        {
            let _ = (binary_path, target, socket_path);
        }
        #[cfg(unix)]
        {
            let _ =
                run_control_command(binary_path, socket_path, "exit", &target.destination_arg());
            if socket_path.exists() {
                let _ = std::fs::remove_file(socket_path);
            }
            if let Ok(mut guard) = self.tracked.lock() {
                guard.remove(&target.control_key());
            }
        }
    }

    pub(crate) fn close_all(&self) {
        #[cfg(unix)]
        {
            let entries: Vec<TrackedMaster> = {
                let Ok(mut guard) = self.tracked.lock() else {
                    return;
                };
                guard.drain().map(|(_, value)| value).collect()
            };
            for entry in entries {
                let _ = run_control_command(
                    &entry.binary_path,
                    &entry.socket_path,
                    "exit",
                    &entry.destination,
                );
                if entry.socket_path.exists() {
                    let _ = std::fs::remove_file(&entry.socket_path);
                }
            }
        }
    }
}

#[cfg(unix)]
fn ensure_control_socket_dir() -> Result<PathBuf, String> {
    use std::os::unix::fs::PermissionsExt;

    let uid = unsafe { libc::geteuid() };
    let mut candidates = Vec::new();
    if let Some(runtime_dir) = std::env::var_os("XDG_RUNTIME_DIR") {
        let candidate = PathBuf::from(runtime_dir).join("ss-cm");
        if candidate.to_string_lossy().len() <= MAX_UNIX_SOCKET_PATH_BYTES.saturating_sub(24) {
            candidates.push(candidate);
        }
    }
    candidates.push(PathBuf::from(format!("/tmp/ss-cm-{uid}")));

    for dir in candidates {
        if std::fs::create_dir_all(&dir).is_ok()
            && std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).is_ok()
        {
            return Ok(dir);
        }
    }
    Err("failed to create OpenSSH ControlMaster socket directory".to_string())
}

#[cfg(unix)]
fn run_control_command(
    binary_path: &Path,
    socket_path: &Path,
    action: &str,
    destination: &str,
) -> bool {
    let mut opt = std::ffi::OsString::from("ControlPath=");
    opt.push(socket_path.as_os_str());
    let mut cmd = Command::new(binary_path);
    cmd.arg("-O")
        .arg(action)
        .arg("-o")
        .arg(opt)
        .arg("--")
        .arg(destination)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let deadline = Instant::now() + CONTROL_COMMAND_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn socket_path_respects_unix_sun_path_limit_and_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let manager = ControlMasterManager::default();
        let target = SystemSshTarget::Alias("enterprise-bastion-host".to_string());
        let socket = manager
            .socket_path_for(Path::new("/usr/bin/ssh"), &target)
            .expect("should produce unix socket path");
        assert!(socket.to_string_lossy().len() <= MAX_UNIX_SOCKET_PATH_BYTES);
        let parent = socket.parent().unwrap();
        let mode = std::fs::metadata(parent).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
    }
}
