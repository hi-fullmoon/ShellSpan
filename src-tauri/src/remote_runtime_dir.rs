use crate::models::RemoteConnectionRequest;
use crate::sftp_pool::SftpTransferLimiter;
use ssh2::{Session, Sftp};
use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use uuid::Uuid;

// Keep Unix domain socket paths comfortably under Linux's 108-byte `sun_path` limit:
// - fallback (`$XDG_RUNTIME_DIR` / `/tmp`): `{parent}/.ss-nip-<32>/control.control` (+57 bytes)
// - managed (`~/.shellspan[-dev]-server/run/nip`): `{parent}/<32>/control.control` (+49 bytes)
pub(crate) const MAX_EXEC_FALLBACK_PARENT_BYTES: usize = 48;
pub(crate) const MAX_EXEC_MANAGED_PARENT_BYTES: usize = 52;
pub(crate) const MAX_MANAGED_RUNTIME_PARENT_BYTES: usize = 180;
pub(crate) const STALE_RUNTIME_MAX_AGE_SECS: u64 = 24 * 60 * 60;
const PROC_RUNTIME_CACHE_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_PROC_RUNTIME_CACHE_ENTRIES: usize = 64;
const MAX_PROC_STALE_CLEANUPS: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RuntimeDirCapability {
    Exec,
    Fifo,
    File,
}

impl RuntimeDirCapability {
    pub(crate) fn max_parent_bytes(self, is_managed: bool) -> usize {
        match (self, is_managed) {
            (Self::Exec, true) => MAX_EXEC_MANAGED_PARENT_BYTES,
            (Self::Exec, false) => MAX_EXEC_FALLBACK_PARENT_BYTES,
            (Self::Fifo | Self::File, _) => MAX_MANAGED_RUNTIME_PARENT_BYTES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedRuntimeDir {
    pub(crate) path: String,
    pub(crate) remote_now_secs: Option<u64>,
    pub(crate) is_managed: bool,
}

impl ResolvedRuntimeDir {
    /// Under a managed `~/.shellspan[-dev]-server/run/<subdir>` directory the parent
    /// path already namespaces the entry, so use the compact 32-hex ID directly.
    /// Only when falling back to shared `/tmp` or `$XDG_RUNTIME_DIR` do we
    /// prepend `fallback_prefix`.
    pub(crate) fn entry_path(&self, fallback_prefix: &str, id_hex: &str, suffix: &str) -> String {
        if self.is_managed {
            format!("{}/{id_hex}{suffix}", self.path)
        } else {
            format!("{}/{fallback_prefix}{id_hex}{suffix}", self.path)
        }
    }

    pub(crate) fn matches_stale_entry_name(
        &self,
        name: &str,
        fallback_prefix: &str,
        suffix: &str,
    ) -> bool {
        if self.is_managed {
            is_hex_prefixed_name(name, "", suffix)
        } else {
            is_hex_prefixed_name(name, fallback_prefix, suffix)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StaleEntryKind {
    Directory,
    RegularFile,
}

fn is_valid_subdir_name(subdir: &str) -> bool {
    !subdir.is_empty()
        && subdir.len() <= 32
        && subdir
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub(crate) fn is_valid_runtime_parent(path: &str, max_len: usize) -> bool {
    let trimmed = path.trim_end_matches('/');
    !trimmed.is_empty()
        && trimmed.starts_with('/')
        && trimmed.len() <= max_len
        && !trimmed
            .bytes()
            .any(|b| b < 0x20 || b == 0x7f || b == b'\'' || b == b'"' || b == b'\\')
        && !trimmed.split('/').any(|segment| segment == "..")
}

pub(crate) fn is_managed_runtime_dir_path(path: &str) -> bool {
    let normalized = path.trim_end_matches('/');
    let path = Path::new(normalized);
    let Some(subdir) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    is_valid_subdir_name(subdir)
        && path
            .parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
            == Some("run")
        && path
            .parent()
            .and_then(|parent| parent.parent())
            .and_then(|grandparent| grandparent.file_name())
            .and_then(|name| name.to_str())
            == Some(crate::path_utils::remote_server_directory_name())
}

pub(crate) fn parse_runtime_dir_output(
    tag: &str,
    output: &[u8],
    capability: RuntimeDirCapability,
) -> Option<(String, Option<u64>)> {
    let prefix = format!("{tag}\t");
    let mut records = output
        .split(|byte| *byte == b'\n')
        .filter_map(|line| line.strip_prefix(prefix.as_bytes()));
    let record = std::str::from_utf8(records.next()?).ok()?.trim();
    if records.next().is_some() {
        return None;
    }
    let (candidate, epoch) = match record.split_once('\t') {
        Some((path, secs)) => (path.trim(), secs.trim().parse::<u64>().ok()),
        None => (record, None),
    };
    let normalized = candidate.trim_end_matches('/');
    let max_len = capability.max_parent_bytes(is_managed_runtime_dir_path(normalized));
    is_valid_runtime_parent(normalized, max_len).then(|| (normalized.to_string(), epoch))
}

fn build_probe_script(
    tag: &str,
    probe_id: &str,
    subdir: &str,
    capability: RuntimeDirCapability,
) -> String {
    debug_assert!(is_valid_subdir_name(subdir));
    let managed_max_len = capability.max_parent_bytes(true);
    let fallback_max_len = capability.max_parent_bytes(false);
    let probe_action = match capability {
        RuntimeDirCapability::Exec => format!(
            r#"  p="$dir/.ss-probe-{probe_id}"
  (umask 077 && set -C && printf '#!/bin/sh\nexit 0\n' > "$p" && command chmod 700 "$p" && "$p") 2>/dev/null
  rc=$?
  command rm -f "$p" 2>/dev/null || true
  [ "$rc" -eq 0 ] || return 1"#
        ),
        RuntimeDirCapability::Fifo => format!(
            r#"  p="$dir/.ss-probe-{probe_id}"
  (umask 077 && command mkfifo -m 600 "$p") 2>/dev/null
  rc=$?
  command rm -f "$p" 2>/dev/null || true
  [ "$rc" -eq 0 ] || return 1"#
        ),
        RuntimeDirCapability::File => format!(
            r#"  p="$dir/.ss-probe-{probe_id}"
  (umask 077 && set -C && printf '' > "$p") 2>/dev/null
  rc=$?
  command rm -f "$p" 2>/dev/null || true
  [ "$rc" -eq 0 ] || return 1"#
        ),
    };

    let managed_block = if is_valid_subdir_name(subdir) {
        let server_dir = crate::path_utils::remote_server_directory_name();
        format!(
            r#"if [ -n "${{HOME:-}}" ] && [ "${{HOME}}" != "/" ]; then
  ss_try_managed "${{HOME%/}}/{server_dir}" "${{HOME%/}}/{server_dir}/run" "${{HOME%/}}/{server_dir}/run/{subdir}" && exit 0
fi"#
        )
    } else {
        String::new()
    };

    let xdg_block = if capability == RuntimeDirCapability::Exec {
        "ss_try_dir \"${XDG_RUNTIME_DIR:-}\" && exit 0\n"
    } else {
        ""
    };

    format!(
        r#"ss_check_dir() {{
  dir=$1
  max_len=$2
  [ -n "$dir" ] || return 1
  [ "${{#dir}}" -le "$max_len" ] || return 1
  [ -d "$dir" ] && [ ! -L "$dir" ] && [ -w "$dir" ] || return 1
{probe_action}
  now=$(command date +%s 2>/dev/null || true)
  printf '\n%s\t%s\t%s\n' '{tag}' "$dir" "$now"
  return 0
}}
ss_try_dir() {{
  ss_check_dir "$1" {fallback_max_len}
}}
ss_try_managed() {{
  base=$1
  run=$2
  sub=$3
  [ "${{#sub}}" -le {managed_max_len} ] || return 1
  [ ! -L "$base" ] && [ ! -L "$run" ] && [ ! -L "$sub" ] || return 1
  (umask 077 && command mkdir -p "$sub") 2>/dev/null || return 1
  [ ! -L "$base" ] && [ ! -L "$run" ] && [ ! -L "$sub" ] || return 1
  command chmod 700 "$base" "$run" "$sub" 2>/dev/null || return 1
  ss_check_dir "$sub" {managed_max_len}
}}
{xdg_block}{managed_block}
ss_try_dir "/tmp" && exit 0
exit 1"#
    )
}

fn read_probe_output(session: &Session, command: &str) -> Result<Vec<u8>, String> {
    let mut channel = session
        .channel_session()
        .map_err(|error| format!("failed to open runtime dir probe channel: {error}"))?;
    channel
        .exec(command)
        .map_err(|error| format!("failed to run runtime dir probe: {error}"))?;
    let mut output = Vec::new();
    (&mut channel)
        .take(8_193)
        .read_to_end(&mut output)
        .map_err(|error| format!("failed to read runtime dir probe output: {error}"))?;
    if output.len() > 8_192 {
        return Err("runtime dir probe output exceeded the limit".into());
    }
    channel
        .wait_close()
        .map_err(|error| format!("failed to close runtime dir probe channel: {error}"))?;
    let status = channel
        .exit_status()
        .map_err(|error| format!("failed to read runtime dir probe status: {error}"))?;
    if status == 0 {
        Ok(output)
    } else {
        Err(format!("runtime dir probe exited with status {status}"))
    }
}

pub(crate) fn resolve_remote_runtime_dir(
    session: &Session,
    subdir: &str,
    capability: RuntimeDirCapability,
) -> ResolvedRuntimeDir {
    let tag = format!("shellspan-rt-{}", Uuid::new_v4().simple());
    let probe_id = Uuid::new_v4().simple().to_string();
    let script = build_probe_script(&tag, &probe_id, subdir, capability);
    match read_probe_output(session, &script)
        .ok()
        .and_then(|output| parse_runtime_dir_output(&tag, &output, capability))
    {
        Some((path, remote_now_secs)) => ResolvedRuntimeDir {
            is_managed: is_managed_runtime_dir_path(&path),
            path,
            remote_now_secs,
        },
        None => ResolvedRuntimeDir {
            path: "/tmp".to_string(),
            remote_now_secs: None,
            is_managed: false,
        },
    }
}

pub(crate) fn managed_runtime_ancestors(entry_path: &Path) -> Vec<&Path> {
    let Some(subdir_dir) = entry_path.parent() else {
        return Vec::new();
    };
    let Some(subdir_name) = subdir_dir.file_name().and_then(|name| name.to_str()) else {
        return Vec::new();
    };
    if !is_valid_subdir_name(subdir_name) {
        return Vec::new();
    }
    let Some(run_dir) = subdir_dir.parent() else {
        return Vec::new();
    };
    if run_dir.file_name().and_then(|name| name.to_str()) != Some("run") {
        return Vec::new();
    }
    let Some(server_dir) = run_dir.parent() else {
        return Vec::new();
    };
    if server_dir.file_name().and_then(|name| name.to_str())
        != Some(crate::path_utils::remote_server_directory_name())
    {
        return Vec::new();
    }
    vec![subdir_dir, run_dir, server_dir]
}

pub(crate) fn cleanup_empty_managed_ancestors(sftp: &Sftp, entry_path: &str) {
    for ancestor in managed_runtime_ancestors(Path::new(entry_path)) {
        if sftp.rmdir(ancestor).is_err() {
            break;
        }
    }
}

pub(crate) fn is_hex_prefixed_name(name: &str, prefix: &str, suffix: &str) -> bool {
    name.strip_prefix(prefix)
        .and_then(|rest| rest.strip_suffix(suffix))
        .is_some_and(|hex| hex.len() == 32 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn cleanup_stale_runtime_entries<M, C>(
    sftp: &Sftp,
    parent: &str,
    remote_now_secs: Option<u64>,
    owner_uid: Option<u32>,
    current_entry: Option<&str>,
    entry_kind: StaleEntryKind,
    max_cleanups: usize,
    matches_name: M,
    mut remove_entry: C,
) where
    M: Fn(&str) -> bool,
    C: FnMut(&Sftp, &str),
{
    let Some(now) = remote_now_secs else {
        return;
    };
    let cutoff = now.saturating_sub(STALE_RUNTIME_MAX_AGE_SECS);
    let Ok(entries) = sftp.readdir(Path::new(parent)) else {
        return;
    };
    let mut cleaned = 0usize;
    for (path, _) in entries {
        if cleaned >= max_cleanups {
            break;
        }
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        if !matches_name(name) {
            continue;
        }
        if current_entry.is_some() && path.to_str() == current_entry {
            continue;
        }
        // Always use lstat so a planted symlink in /tmp is never followed.
        let Ok(lstat) = sftp.lstat(&path) else {
            continue;
        };
        if let Some(uid) = owner_uid {
            if lstat.uid != Some(uid) {
                continue;
            }
        }
        let file_type = lstat.perm.map(|mode| mode & 0o170000);
        let type_matches = match entry_kind {
            StaleEntryKind::Directory => file_type == Some(0o040000),
            StaleEntryKind::RegularFile => file_type == Some(0o100000),
        };
        if !type_matches {
            continue;
        }
        if lstat.mtime.is_some_and(|mtime| mtime <= cutoff) {
            if let Some(path_str) = path.to_str() {
                remove_entry(sftp, path_str);
                cleaned += 1;
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProcRuntimeDir {
    pub(crate) path: String,
    pub(crate) is_managed: bool,
}

impl ProcRuntimeDir {
    pub(crate) fn pid_file_path(&self, id_hex: &str) -> String {
        if self.is_managed {
            format!("{}/{id_hex}.pid", self.path)
        } else {
            format!("{}/.shellspan-proc-{id_hex}.pid", self.path)
        }
    }
}

struct CachedRuntimeDir {
    dir: ProcRuntimeDir,
    expires_at: Instant,
}

fn proc_runtime_cache() -> &'static Mutex<HashMap<String, CachedRuntimeDir>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedRuntimeDir>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn is_proc_receipt_file_name(name: &str, is_managed: bool) -> bool {
    let prefix = if is_managed { "" } else { ".shellspan-proc-" };
    is_hex_prefixed_name(name, prefix, ".pid") || is_hex_prefixed_name(name, prefix, ".exit")
}

pub(crate) fn resolve_cached_proc_runtime_dir(
    session: &Session,
    connection: &RemoteConnectionRequest,
) -> ProcRuntimeDir {
    let host_key = SftpTransferLimiter::host_bucket_key(connection);
    let now = Instant::now();
    {
        let mut cache = proc_runtime_cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = cache.get(&host_key) {
            if now < entry.expires_at {
                return entry.dir.clone();
            }
        }
        cache.remove(&host_key);
    }

    let resolved = resolve_remote_runtime_dir(session, "proc", RuntimeDirCapability::File);
    if resolved.remote_now_secs.is_some() {
        if let Ok(sftp) = session.sftp() {
            let owner_uid = if resolved.is_managed {
                sftp.lstat(Path::new(&resolved.path))
                    .ok()
                    .and_then(|stat| stat.uid)
            } else {
                None
            };
            // Only sweep /tmp when we know the owner uid; for managed proc dirs
            // (0o700 under user's HOME) owner_uid is already the directory owner.
            if resolved.is_managed || owner_uid.is_some() {
                let is_managed = resolved.is_managed;
                cleanup_stale_runtime_entries(
                    &sftp,
                    &resolved.path,
                    resolved.remote_now_secs,
                    owner_uid,
                    None,
                    StaleEntryKind::RegularFile,
                    MAX_PROC_STALE_CLEANUPS,
                    move |name| is_proc_receipt_file_name(name, is_managed),
                    |sftp, path| {
                        let _ = sftp.unlink(Path::new(path));
                    },
                );
            }
        }
    }

    let proc_dir = ProcRuntimeDir {
        path: resolved.path,
        is_managed: resolved.is_managed,
    };
    let mut cache = proc_runtime_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if cache.len() >= MAX_PROC_RUNTIME_CACHE_ENTRIES {
        cache.retain(|_, entry| now < entry.expires_at);
        if cache.len() >= MAX_PROC_RUNTIME_CACHE_ENTRIES {
            if let Some(oldest_key) = cache
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at)
                .map(|(key, _)| key.clone())
            {
                cache.remove(&oldest_key);
            }
        }
    }
    cache.insert(
        host_key,
        CachedRuntimeDir {
            dir: proc_dir.clone(),
            expires_at: Instant::now() + PROC_RUNTIME_CACHE_TTL,
        },
    );
    proc_dir
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_runtime_dir_output_enforces_bounds_and_safety() {
        let server_dir = crate::path_utils::remote_server_directory_name();
        let integration_dir = format!("/home/alice/{server_dir}/run/integration");
        let integration_output = format!("banner\ntag\t{integration_dir}/\t1700000000\n");
        assert_eq!(
            parse_runtime_dir_output(
                "tag",
                integration_output.as_bytes(),
                RuntimeDirCapability::Fifo
            ),
            Some((integration_dir, Some(1_700_000_000)))
        );
        // Managed nip directory permits up to 52 bytes (`.../run/nip/<32>/control.control` <= 101).
        let nip_dir = format!("/home/administrator/{server_dir}/run/nip");
        let nip_output = format!("tag\t{nip_dir}\t1700000000\n");
        assert_eq!(
            parse_runtime_dir_output("tag", nip_output.as_bytes(), RuntimeDirCapability::Exec),
            Some((nip_dir, Some(1_700_000_000)))
        );
        assert_eq!(
            parse_runtime_dir_output("tag", b"tag\t/\t1700000000\n", RuntimeDirCapability::Fifo),
            None
        );
        assert_eq!(
            parse_runtime_dir_output(
                "tag",
                b"tag\t/tmp/../etc\t1700000000\n",
                RuntimeDirCapability::Fifo
            ),
            None
        );
        let duplicate_output = format!("tag\t/tmp\ntag\t/home/u/{server_dir}/run/nip\n");
        assert_eq!(
            parse_runtime_dir_output(
                "tag",
                duplicate_output.as_bytes(),
                RuntimeDirCapability::Exec
            ),
            None
        );
    }

    #[test]
    fn managed_runtime_ancestors_matches_only_run_subdir_layout() {
        let server_dir = crate::path_utils::remote_server_directory_name();
        let other_server_dir = if cfg!(debug_assertions) {
            crate::path_utils::SHELLSPAN_REMOTE_SERVER_DIRECTORY
        } else {
            crate::path_utils::SHELLSPAN_DEV_REMOTE_SERVER_DIRECTORY
        };
        let root_server = format!("/root/{server_dir}");
        let root_run = format!("{root_server}/run");
        let root_nip = format!("{root_run}/nip");
        let root_nip_entry = format!("{root_nip}/0123456789abcdef0123456789abcdef");
        assert_eq!(
            managed_runtime_ancestors(Path::new(&root_nip_entry)),
            vec![
                Path::new(&root_nip),
                Path::new(&root_run),
                Path::new(&root_server),
            ]
        );
        let alice_server = format!("/home/alice/{server_dir}");
        let alice_run = format!("{alice_server}/run");
        let alice_integration = format!("{alice_run}/integration");
        let alice_integration_entry =
            format!("{alice_integration}/0123456789abcdef0123456789abcdef");
        assert_eq!(
            managed_runtime_ancestors(Path::new(&alice_integration_entry)),
            vec![
                Path::new(&alice_integration),
                Path::new(&alice_run),
                Path::new(&alice_server),
            ]
        );
        let alice_vim = format!("{alice_run}/vim");
        let alice_vim_entry = format!("{alice_vim}/0123456789abcdef0123456789abcdef");
        assert_eq!(
            managed_runtime_ancestors(Path::new(&alice_vim_entry)),
            vec![
                Path::new(&alice_vim),
                Path::new(&alice_run),
                Path::new(&alice_server),
            ]
        );
        let other_entry =
            format!("/root/{other_server_dir}/run/nip/0123456789abcdef0123456789abcdef");
        assert!(managed_runtime_ancestors(Path::new(&other_entry)).is_empty());
        assert!(managed_runtime_ancestors(Path::new("/tmp/.shellspan-vim-abc")).is_empty());
        assert!(managed_runtime_ancestors(Path::new("/run/user/1000/.ss-nip-0123")).is_empty());
    }

    #[test]
    fn probe_script_matches_capability_and_subdir() {
        let server_dir = crate::path_utils::remote_server_directory_name();
        let fifo = build_probe_script("t1", "p1", "vim", RuntimeDirCapability::Fifo);
        assert!(fifo.contains("mkfifo -m 600"));
        assert!(fifo.contains(&format!("{server_dir}/run/vim")));
        assert!(!fifo.contains("XDG_RUNTIME_DIR"));

        let exec = build_probe_script("t2", "p2", "nip", RuntimeDirCapability::Exec);
        assert!(exec.contains("XDG_RUNTIME_DIR"));
        assert!(exec.contains(&format!("{server_dir}/run/nip")));
        assert!(exec.contains("#!/bin/sh"));

        let file = build_probe_script("t3", "p3", "proc", RuntimeDirCapability::File);
        assert!(file.contains("set -C"));
        assert!(file.contains(&format!("{server_dir}/run/proc")));
        assert!(!file.contains("mkfifo"));
    }

    #[test]
    fn hex_prefixed_and_proc_receipt_name_matchers_are_strict() {
        let server_dir = crate::path_utils::remote_server_directory_name();
        let hex32 = "0123456789abcdef0123456789abcdef";

        // Managed directories use compact 32-hex IDs without redundant prefixes.
        let managed_nip = ResolvedRuntimeDir {
            path: format!("/home/alice/{server_dir}/run/nip"),
            remote_now_secs: None,
            is_managed: true,
        };
        assert_eq!(
            managed_nip.entry_path(".ss-nip-", hex32, ""),
            format!("/home/alice/{server_dir}/run/nip/{hex32}")
        );
        assert!(managed_nip.matches_stale_entry_name(hex32, ".ss-nip-", ""));
        assert!(!managed_nip.matches_stale_entry_name(&format!(".ss-nip-{hex32}"), ".ss-nip-", ""));
        assert!(!managed_nip.matches_stale_entry_name("not-hex", ".ss-nip-", ""));

        // Fallback `/tmp` or `$XDG_RUNTIME_DIR` strictly requires the fallback prefix.
        let fallback_nip = ResolvedRuntimeDir {
            path: "/tmp".into(),
            remote_now_secs: None,
            is_managed: false,
        };
        assert_eq!(
            fallback_nip.entry_path(".ss-nip-", hex32, ""),
            format!("/tmp/.ss-nip-{hex32}")
        );
        assert!(!fallback_nip.matches_stale_entry_name(hex32, ".ss-nip-", ""));
        assert!(fallback_nip.matches_stale_entry_name(&format!(".ss-nip-{hex32}"), ".ss-nip-", ""));

        let managed_proc = ProcRuntimeDir {
            path: format!("/home/alice/{server_dir}/run/proc"),
            is_managed: true,
        };
        assert_eq!(
            managed_proc.pid_file_path(hex32),
            format!("/home/alice/{server_dir}/run/proc/{hex32}.pid")
        );
        assert!(is_proc_receipt_file_name(&format!("{hex32}.pid"), true));
        assert!(is_proc_receipt_file_name(&format!("{hex32}.exit"), true));
        assert!(!is_proc_receipt_file_name(
            &format!(".shellspan-proc-{hex32}.pid"),
            true
        ));
        assert!(!is_proc_receipt_file_name(&format!("{hex32}.pid"), false));
        assert!(is_proc_receipt_file_name(
            &format!(".shellspan-proc-{hex32}.pid"),
            false
        ));
        assert!(is_proc_receipt_file_name(
            &format!(".shellspan-proc-{hex32}.exit"),
            false
        ));
        assert!(!is_proc_receipt_file_name(
            &format!(".shellspan-proc-{hex32}.tmp"),
            false
        ));
        assert!(!is_proc_receipt_file_name(
            ".shellspan-proc-short.pid",
            false
        ));
    }
}
