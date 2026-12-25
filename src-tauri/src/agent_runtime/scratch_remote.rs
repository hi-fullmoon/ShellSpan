//! Credential-backed SFTP provisioning and collection. Never execute cleanup shell text.
use std::path::Path;

use ssh2::{FileStat, Sftp};

use super::{Record, ScratchServices, MAX_TREE_ENTRIES, WORKSPACE_KEY_LEN};

fn with_sftp<T>(
    record: &Record,
    services: &ScratchServices<'_>,
    operation: impl FnOnce(&Sftp, &str) -> Result<T, String>,
) -> Result<T, String> {
    let target = super::super::native_adapter::target_native(&record.target)?;
    if crate::remote_sandbox::binding_for_target(&target, services.database, services.known_hosts)?
        .is_some_and(|binding| binding.state.policy.is_some())
    {
        return Err("SANDBOX_TOOL_UNAVAILABLE: legacy remote scratch cannot use host SFTP".into());
    }
    let connection = super::super::connection_for_remote_target(
        &target,
        services.database,
        services.credentials,
    )?;
    let connected = crate::connection::connect_sftp(&connection, None, Some(services.known_hosts))
        .map_err(|e| format!("scratch SFTP connection failed: {e:?}"))?;
    let connected = connected
        .lock()
        .map_err(|_| "scratch SFTP connection unavailable")?;
    connected.session.set_timeout(1_000);
    let home = connected
        .sftp
        .realpath(Path::new("."))
        .map_err(|e| e.to_string())?;
    let home = home.to_str().ok_or("remote home is not UTF-8")?;
    if !home.starts_with('/') || home == "/" {
        return Err("remote scratch needs a private account home".into());
    }
    operation(&connected.sftp, home)
}

const REMOTE_INSTANCE_KEY_LEN: usize = 12;

struct RemoteScratchPaths {
    server_root: String,
    scratch_root: String,
    workspace: String,
}

fn short_prefix(value: &str, max_len: usize) -> &str {
    value.get(..max_len).unwrap_or(value)
}

fn paths(home: &str, instance: &str, key: &str) -> RemoteScratchPaths {
    paths_for_server_dir(
        home,
        crate::path_utils::remote_server_directory_name(),
        instance,
        key,
    )
}

fn paths_for_server_dir(
    home: &str,
    server_dir: &str,
    instance: &str,
    key: &str,
) -> RemoteScratchPaths {
    let home = home.trim_end_matches('/');
    let server_root = format!("{home}/{server_dir}");
    let scratch_root = format!("{server_root}/scratch");
    let workspace = format!(
        "{scratch_root}/{}-{}",
        short_prefix(instance, REMOTE_INSTANCE_KEY_LEN),
        short_prefix(key, WORKSPACE_KEY_LEN),
    );
    RemoteScratchPaths {
        server_root,
        scratch_root,
        workspace,
    }
}

fn ensure_private_dir(
    sftp: &Sftp,
    path: &str,
    uid: u32,
    must_not_exist: bool,
) -> Result<(), String> {
    match sftp.lstat(Path::new(path)) {
        Ok(_) if must_not_exist => Err(
            "AGENT_SCRATCH_DIRECTORY_OCCUPIED: temporary directory has no matching ownership record"
                .into(),
        ),
        Ok(stat) => private_directory(&stat, uid),
        Err(e) if missing(&e) => {
            sftp.mkdir(Path::new(path), 0o700)
                .map_err(|e| e.to_string())?;
            private_directory(
                &sftp.lstat(Path::new(path)).map_err(|e| e.to_string())?,
                uid,
            )
        }
        Err(e) => Err(e.to_string()),
    }
}

pub(super) fn provision(
    instance: &str,
    key: &str,
    record: &Record,
    services: &ScratchServices<'_>,
) -> Result<String, String> {
    with_sftp(record, services, |sftp, home| {
        let layout = paths(home, instance, key);
        if record
            .remote_root
            .as_ref()
            .is_some_and(|old| old != &layout.workspace)
        {
            return Err("remote scratch home changed; existing files were retained".into());
        }
        let uid = sftp
            .stat(Path::new(home))
            .map_err(|e| e.to_string())?
            .uid
            .ok_or("missing remote owner")?;
        ensure_private_dir(sftp, &layout.server_root, uid, false)?;
        ensure_private_dir(sftp, &layout.scratch_root, uid, false)?;
        ensure_private_dir(sftp, &layout.workspace, uid, record.remote_root.is_none())?;
        Ok(layout.workspace)
    })
}

pub(super) fn bytes(
    instance: &str,
    record: &Record,
    services: &ScratchServices<'_>,
) -> Result<u64, String> {
    if record.remote_root.is_none() {
        return Ok(0);
    }
    with_sftp(record, services, |sftp, home| {
        let Some(validated) = validate(sftp, home, instance, record)? else {
            return Ok(0);
        };
        let entries = tree(sftp, &validated.workspace)?;
        Ok(entries.iter().fold(0_u64, |total, (_, stat)| {
            total.saturating_add(stat.size.unwrap_or(0))
        }))
    })
}

pub(super) fn cleanup(
    instance: &str,
    record: &Record,
    services: &ScratchServices<'_>,
) -> Result<(), String> {
    if record.remote_root.is_none() {
        return Ok(());
    }
    with_sftp(record, services, |sftp, home| {
        let Some(validated) = validate(sftp, home, instance, record)? else {
            return Ok(());
        };
        let entries = tree(sftp, &validated.workspace)?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        // Validate the complete tree first. A symlink or special file leaves the
        // workspace pending cleanup instead of following a path outside it.
        for (path, stat) in entries.into_iter().rev() {
            if std::time::Instant::now() >= deadline {
                return Err("remote scratch cleanup deadline exceeded".into());
            }
            if stat.is_dir() {
                sftp.rmdir(Path::new(&path))
            } else {
                sftp.unlink(Path::new(&path))
            }
            .map_err(|e| format!("remote scratch cleanup deferred: {e}"))?;
        }
        // Best-effort prune empty managed ancestors so no empty shell directories remain.
        for ancestor in [&validated.scratch_root, &validated.server_root] {
            if std::time::Instant::now() >= deadline {
                break;
            }
            if sftp.rmdir(Path::new(ancestor)).is_err() {
                break;
            }
        }
        Ok(())
    })
}

fn validate(
    sftp: &Sftp,
    home: &str,
    instance: &str,
    record: &Record,
) -> Result<Option<RemoteScratchPaths>, String> {
    let layout = paths(home, instance, &record.key);
    if record.remote_root.as_deref() != Some(layout.workspace.as_str()) {
        return Err("remote scratch ownership mismatch".into());
    }
    let uid = sftp
        .stat(Path::new(home))
        .map_err(|e| e.to_string())?
        .uid
        .ok_or("missing remote owner")?;
    for path in [&layout.server_root, &layout.scratch_root, &layout.workspace] {
        match sftp.lstat(Path::new(path)) {
            Ok(stat) => private_directory(&stat, uid)?,
            Err(e) if missing(&e) => return Ok(None),
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(Some(layout))
}

fn private_directory(stat: &FileStat, uid: u32) -> Result<(), String> {
    if !stat.is_dir() || stat.uid != Some(uid) || stat.perm.is_none_or(|mode| mode & 0o077 != 0) {
        return Err("remote scratch directory is not private or its owner changed".into());
    }
    Ok(())
}

fn tree(sftp: &Sftp, root: &str) -> Result<Vec<(String, FileStat)>, String> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut pending = vec![(root.to_string(), 0)];
    let mut result = Vec::new();
    while let Some((path, depth)) = pending.pop() {
        if std::time::Instant::now() >= deadline {
            return Err("remote scratch inspection deadline exceeded".into());
        }
        if result.len() >= MAX_TREE_ENTRIES || depth > 32 {
            return Err("remote scratch inspection limit exceeded".into());
        }
        let stat = sftp.lstat(Path::new(&path)).map_err(|e| e.to_string())?;
        if stat.is_dir() {
            for (child, _) in sftp.readdir(Path::new(&path)).map_err(|e| e.to_string())? {
                let name = child
                    .file_name()
                    .and_then(|n| n.to_str())
                    .ok_or("invalid remote scratch name")?;
                if matches!(name, "." | "..") {
                    continue;
                }
                if name.contains(['/', '\\']) || name.chars().any(char::is_control) {
                    return Err("unsupported remote scratch filename".into());
                }
                pending.push((format!("{path}/{name}"), depth + 1));
                if pending.len() > MAX_TREE_ENTRIES {
                    return Err("remote scratch inspection limit exceeded".into());
                }
            }
        } else if !stat.is_file() {
            return Err("remote scratch symlink or special file rejected".into());
        }
        result.push((path, stat));
    }
    Ok(result)
}

fn missing(error: &ssh2::Error) -> bool {
    matches!(error.code(), ssh2::ErrorCode::SFTP(2 | 10))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_scratch_paths_use_compact_layout_and_mode_root() {
        let instance = "2722cb831d52428cadd6507529e3cc82";
        let key = "3d8ba9d8b26b75e76e0ee4b0b57d253737207bb68b0f647d2cc899542cfca416";
        let server_dir = crate::path_utils::remote_server_directory_name();

        let layout = paths("/root/", instance, key);
        assert_eq!(layout.server_root, format!("/root/{server_dir}"));
        assert_eq!(layout.scratch_root, format!("/root/{server_dir}/scratch"));
        assert_eq!(
            layout.workspace,
            format!("/root/{server_dir}/scratch/2722cb831d52-3d8ba9d8b26b75e7")
        );

        let prod = paths_for_server_dir(
            "/root/",
            crate::path_utils::SHELLSPAN_REMOTE_SERVER_DIRECTORY,
            instance,
            key,
        );
        assert_eq!(
            prod.workspace,
            "/root/.shellspan-server/scratch/2722cb831d52-3d8ba9d8b26b75e7"
        );
        let dev = paths_for_server_dir(
            "/root/",
            crate::path_utils::SHELLSPAN_DEV_REMOTE_SERVER_DIRECTORY,
            instance,
            key,
        );
        assert_eq!(
            dev.workspace,
            "/root/.shellspan-dev-server/scratch/2722cb831d52-3d8ba9d8b26b75e7"
        );
    }
}
