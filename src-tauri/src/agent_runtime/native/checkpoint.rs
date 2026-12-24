use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use uuid::Uuid;

const CHECKPOINT_TTL_MS: u64 = 7 * 24 * 60 * 60 * 1_000;
const MAX_CHECKPOINTS_PER_SESSION: usize = 64;
const MAX_CHECKPOINTS_TOTAL: usize = 512;
const MAX_CHECKPOINT_BYTES: u64 = 256 * 1024 * 1024;
pub(super) const MAX_CHECKPOINT_FILE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CheckpointTargetKindNative {
    Local,
    Remote,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentFileCheckpointNative {
    pub(crate) checkpoint_id: String,
    pub(crate) task_id: String,
    pub(crate) target_id: String,
    pub(crate) target_kind: CheckpointTargetKindNative,
    pub(crate) target_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) original_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) post_write_sha256: Option<String>,
    pub(crate) original_byte_length: u64,
    pub(crate) created_at_unix_ms: u64,
    pub(crate) expires_at_unix_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) restored_at_unix_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum CheckpointTargetScopeNative {
    Local {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
    },
    Remote {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        profile_id: Option<String>,
        host: String,
        port: u16,
        username: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        root_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        local_root: Option<String>,
    },
}

#[derive(Debug, Clone, Default)]
pub(super) struct CheckpointOriginalMetadataNative {
    pub(super) permissions: Option<u32>,
    pub(super) modified_unix_ms: Option<u64>,
    pub(super) target_scope: Option<CheckpointTargetScopeNative>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PersistedCheckpointNative {
    #[serde(flatten)]
    snapshot: AgentFileCheckpointNative,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    backup_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    permissions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    modified_unix_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target_scope: Option<CheckpointTargetScopeNative>,
}

#[derive(Debug, Clone)]
pub(crate) struct LoadedCheckpointNative {
    pub(crate) snapshot: AgentFileCheckpointNative,
    pub(crate) original_bytes: Option<Vec<u8>>,
    pub(crate) permissions: Option<u32>,
    pub(crate) target_scope: Option<CheckpointTargetScopeNative>,
}

#[derive(Clone, Default)]
pub(crate) struct CheckpointStoreNative {
    lock: Arc<Mutex<u64>>,
}

impl CheckpointStoreNative {
    pub(super) fn create(
        &self,
        root: &Path,
        task_id: &str,
        target_id: &str,
        target_kind: CheckpointTargetKindNative,
        target_path: &str,
        original: Option<&[u8]>,
        metadata: CheckpointOriginalMetadataNative,
    ) -> Result<AgentFileCheckpointNative, String> {
        let mut last_created_ms = self
            .lock
            .lock()
            .map_err(|_| "checkpoint store is unavailable".to_string())?;
        let directory = checkpoint_directory(root);
        prepare_checkpoint_directory(&directory)?;
        cleanup_locked(&directory, current_unix_ms())?;
        if original.is_some_and(|content| content.len() as u64 > MAX_CHECKPOINT_FILE_BYTES) {
            return Err("file exceeds the native checkpoint size limit".into());
        }

        let checkpoint_id = format!("checkpoint-{}", Uuid::new_v4().simple());
        let created_at_unix_ms = current_unix_ms().max(last_created_ms.saturating_add(1));
        *last_created_ms = created_at_unix_ms;
        let backup_file = original.map(|_| format!("{checkpoint_id}.bin"));
        if let (Some(content), Some(file_name)) = (original, backup_file.as_deref()) {
            write_private_atomic(&directory, file_name, content)?;
        }
        let target_path = normalize_checkpoint_target_path(target_kind, target_path);
        let snapshot = AgentFileCheckpointNative {
            checkpoint_id: checkpoint_id.clone(),
            task_id: task_id.to_string(),
            target_id: target_id.to_string(),
            target_kind,
            target_path,
            original_sha256: original.map(sha256_hex),
            post_write_sha256: None,
            original_byte_length: original.map_or(0, |content| content.len() as u64),
            created_at_unix_ms,
            expires_at_unix_ms: created_at_unix_ms.saturating_add(CHECKPOINT_TTL_MS),
            restored_at_unix_ms: None,
        };
        let record = PersistedCheckpointNative {
            snapshot: snapshot.clone(),
            backup_file: backup_file.clone(),
            permissions: metadata.permissions,
            modified_unix_ms: metadata.modified_unix_ms,
            target_scope: metadata.target_scope,
        };
        if let Err(error) = write_record(&directory, &record) {
            if let Some(file_name) = backup_file.as_deref() {
                let _ = fs::remove_file(directory.join(file_name));
            }
            return Err(error);
        }
        enforce_capacity_locked(&directory)?;
        Ok(snapshot)
    }

    pub(crate) fn list_for_task(
        &self,
        root: &Path,
        task_id: &str,
    ) -> Result<Vec<AgentFileCheckpointNative>, String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "checkpoint store is unavailable".to_string())?;
        let directory = checkpoint_directory(root);
        if !directory.exists() {
            return Ok(Vec::new());
        }
        cleanup_locked(&directory, current_unix_ms())?;
        let mut items: Vec<AgentFileCheckpointNative> = load_records(&directory)?
            .into_iter()
            .filter(|record| {
                record.snapshot.task_id == task_id
                    && !is_scratch_target_id(&record.snapshot.target_id)
            })
            .map(|mut record| {
                normalize_checkpoint_snapshot(&mut record.snapshot);
                record.snapshot
            })
            .collect();
        items.sort_by(|left, right| {
            right
                .created_at_unix_ms
                .cmp(&left.created_at_unix_ms)
                .then_with(|| left.checkpoint_id.cmp(&right.checkpoint_id))
        });
        Ok(items)
    }

    pub(crate) fn load(
        &self,
        root: &Path,
        task_id: &str,
        checkpoint_id: &str,
    ) -> Result<LoadedCheckpointNative, String> {
        validate_checkpoint_id(checkpoint_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "checkpoint store is unavailable".to_string())?;
        let directory = checkpoint_directory(root);
        if !directory.exists() {
            return Err("CHECKPOINT_NOT_FOUND: file checkpoint does not exist".into());
        }
        let now = current_unix_ms();
        cleanup_locked(&directory, now)?;
        let record_path = directory.join(format!("{checkpoint_id}.json"));
        if !record_path.exists() {
            return Err("CHECKPOINT_NOT_FOUND: file checkpoint does not exist or expired".into());
        }
        let bytes = read_bounded(&record_path, 64 * 1024)?;
        let mut record: PersistedCheckpointNative = serde_json::from_slice(&bytes)
            .map_err(|error| format!("checkpoint metadata is invalid: {error}"))?;
        if record.snapshot.checkpoint_id != checkpoint_id || record.snapshot.task_id != task_id {
            return Err("CHECKPOINT_NOT_FOUND: checkpoint does not belong to this session".into());
        }
        if record.snapshot.expires_at_unix_ms <= now {
            return Err("CHECKPOINT_NOT_FOUND: file checkpoint has expired".into());
        }
        normalize_checkpoint_snapshot(&mut record.snapshot);
        let original_bytes = match (
            record.backup_file.as_deref(),
            record.snapshot.original_sha256.as_deref(),
        ) {
            (Some(file_name), Some(expected_sha)) => {
                validate_backup_file(file_name, checkpoint_id)?;
                let content = read_bounded(&directory.join(file_name), MAX_CHECKPOINT_FILE_BYTES)?;
                if sha256_hex(&content) != expected_sha {
                    return Err(
                        "CHECKPOINT_CORRUPTED: backup file digest does not match recorded sha256"
                            .into(),
                    );
                }
                Some(content)
            }
            (None, None) => None,
            _ => return Err("CHECKPOINT_CORRUPTED: backup file metadata is inconsistent".into()),
        };
        Ok(LoadedCheckpointNative {
            snapshot: record.snapshot,
            original_bytes,
            permissions: record.permissions,
            target_scope: record.target_scope,
        })
    }

    pub(crate) fn remove(
        &self,
        root: &Path,
        task_id: &str,
        checkpoint_id: &str,
    ) -> Result<(), String> {
        validate_checkpoint_id(checkpoint_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "checkpoint store is unavailable".to_string())?;
        let directory = checkpoint_directory(root);
        let record_path = directory.join(format!("{checkpoint_id}.json"));
        if !record_path.exists() {
            return Ok(());
        }
        let bytes = read_bounded(&record_path, 64 * 1024)?;
        let record: PersistedCheckpointNative = serde_json::from_slice(&bytes)
            .map_err(|error| format!("checkpoint metadata is invalid: {error}"))?;
        if record.snapshot.checkpoint_id != checkpoint_id || record.snapshot.task_id != task_id {
            return Err("CHECKPOINT_NOT_FOUND: checkpoint does not belong to this session".into());
        }
        remove_record_files(&directory, &record)
    }

    pub(crate) fn record_post_write_sha256(
        &self,
        root: &Path,
        task_id: &str,
        checkpoint_id: &str,
        sha256: &str,
    ) -> Result<AgentFileCheckpointNative, String> {
        validate_checkpoint_id(checkpoint_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "checkpoint store is unavailable".to_string())?;
        let directory = checkpoint_directory(root);
        let record_path = directory.join(format!("{checkpoint_id}.json"));
        let bytes = read_bounded(&record_path, 64 * 1024)?;
        let mut record: PersistedCheckpointNative = serde_json::from_slice(&bytes)
            .map_err(|error| format!("checkpoint metadata is invalid: {error}"))?;
        if record.snapshot.checkpoint_id != checkpoint_id || record.snapshot.task_id != task_id {
            return Err("CHECKPOINT_NOT_FOUND: checkpoint does not belong to this session".into());
        }
        normalize_checkpoint_snapshot(&mut record.snapshot);
        record.snapshot.post_write_sha256 = Some(sha256.to_string());
        write_record(&directory, &record)?;
        Ok(record.snapshot)
    }

    pub(crate) fn mark_restored(
        &self,
        root: &Path,
        task_id: &str,
        checkpoint_id: &str,
    ) -> Result<AgentFileCheckpointNative, String> {
        validate_checkpoint_id(checkpoint_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "checkpoint store is unavailable".to_string())?;
        let directory = checkpoint_directory(root);
        let record_path = directory.join(format!("{checkpoint_id}.json"));
        let bytes = read_bounded(&record_path, 64 * 1024)?;
        let mut record: PersistedCheckpointNative = serde_json::from_slice(&bytes)
            .map_err(|error| format!("checkpoint metadata is invalid: {error}"))?;
        if record.snapshot.checkpoint_id != checkpoint_id || record.snapshot.task_id != task_id {
            return Err("CHECKPOINT_NOT_FOUND: checkpoint does not belong to this session".into());
        }
        normalize_checkpoint_snapshot(&mut record.snapshot);
        record.snapshot.restored_at_unix_ms = Some(current_unix_ms());
        write_record(&directory, &record)?;
        Ok(record.snapshot)
    }

    pub(crate) fn inspect_reclaimable(
        &self,
        root: &Path,
        active_session_ids: &std::collections::HashSet<String>,
    ) -> Result<(u64, usize, u64, usize), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "checkpoint store is unavailable".to_string())?;
        let directory = checkpoint_directory(root);
        if !directory.exists() {
            return Ok((0, 0, 0, 0));
        }
        let now = current_unix_ms();
        let records = load_records(&directory)?;
        let mut active_backups = std::collections::HashSet::new();
        let mut total_bytes = 0_u64;
        let mut total_count = 0_usize;
        let mut reclaimable_bytes = 0_u64;
        let mut reclaimable_count = 0_usize;

        for record in &records {
            let record_bytes = record_disk_bytes(&directory, record);
            total_bytes = total_bytes.saturating_add(record_bytes);
            total_count = total_count.saturating_add(1);
            if let Some(file_name) = record.backup_file.as_ref() {
                active_backups.insert(file_name.clone());
            }
            let is_reclaimable = record.snapshot.expires_at_unix_ms <= now
                || !active_session_ids.contains(&record.snapshot.task_id);
            if is_reclaimable {
                reclaimable_bytes = reclaimable_bytes.saturating_add(record_bytes);
                reclaimable_count = reclaimable_count.saturating_add(1);
            }
        }

        for entry in fs::read_dir(&directory)
            .map_err(|error| format!("failed to inspect checkpoint directory: {error}"))?
        {
            let entry =
                entry.map_err(|error| format!("failed to inspect checkpoint entry: {error}"))?;
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("bin") {
                continue;
            }
            let Some(file_name) = path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            if !file_name.starts_with("checkpoint-") || active_backups.contains(file_name) {
                continue;
            }
            if let Ok(metadata) = fs::symlink_metadata(&path) {
                if !metadata.file_type().is_symlink() && metadata.is_file() {
                    let size = metadata.len();
                    total_bytes = total_bytes.saturating_add(size);
                    total_count = total_count.saturating_add(1);
                    reclaimable_bytes = reclaimable_bytes.saturating_add(size);
                    reclaimable_count = reclaimable_count.saturating_add(1);
                }
            }
        }

        Ok((
            total_bytes,
            total_count,
            reclaimable_bytes,
            reclaimable_count,
        ))
    }

    pub(crate) fn cleanup_reclaimable(
        &self,
        root: &Path,
        active_session_ids: &std::collections::HashSet<String>,
    ) -> Result<(usize, u64), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "checkpoint store is unavailable".to_string())?;
        let directory = checkpoint_directory(root);
        if !directory.exists() {
            return Ok((0, 0));
        }
        let now = current_unix_ms();
        let mut active_backups = std::collections::HashSet::new();
        let mut removed = 0_usize;
        let mut freed_bytes = 0_u64;

        for record in load_records(&directory)? {
            let is_reclaimable = record.snapshot.expires_at_unix_ms <= now
                || !active_session_ids.contains(&record.snapshot.task_id);
            if is_reclaimable {
                let bytes = record_disk_bytes(&directory, &record);
                remove_record_files(&directory, &record)?;
                removed = removed.saturating_add(1);
                freed_bytes = freed_bytes.saturating_add(bytes);
            } else if let Some(file_name) = record.backup_file {
                active_backups.insert(file_name);
            }
        }

        for entry in fs::read_dir(&directory)
            .map_err(|error| format!("failed to inspect checkpoint directory: {error}"))?
        {
            let entry =
                entry.map_err(|error| format!("failed to inspect checkpoint entry: {error}"))?;
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("bin") {
                continue;
            }
            let Some(file_name) = path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            if !file_name.starts_with("checkpoint-") || active_backups.contains(file_name) {
                continue;
            }
            let size = fs::symlink_metadata(&path)
                .ok()
                .filter(|meta| !meta.file_type().is_symlink() && meta.is_file())
                .map(|meta| meta.len())
                .unwrap_or(0);
            match fs::remove_file(&path) {
                Ok(()) => {
                    removed = removed.saturating_add(1);
                    freed_bytes = freed_bytes.saturating_add(size);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    log::warn!(
                        "Failed to remove orphan checkpoint backup {}: {error}",
                        path.display()
                    );
                }
            }
        }
        Ok((removed, freed_bytes))
    }
}

fn record_disk_bytes(directory: &Path, record: &PersistedCheckpointNative) -> u64 {
    let mut bytes = 0_u64;
    let record_path = directory.join(format!("{}.json", record.snapshot.checkpoint_id));
    if let Ok(meta) = fs::symlink_metadata(&record_path) {
        if !meta.file_type().is_symlink() && meta.is_file() {
            bytes = bytes.saturating_add(meta.len());
        }
    }
    if let Some(file_name) = record.backup_file.as_deref() {
        let backup_path = directory.join(file_name);
        if let Ok(meta) = fs::symlink_metadata(&backup_path) {
            if !meta.file_type().is_symlink() && meta.is_file() {
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    bytes
}

fn checkpoint_directory(root: &Path) -> PathBuf {
    crate::storage_layout::StorageLayout::new(root).agent_checkpoints_dir()
}

fn prepare_checkpoint_directory(directory: &Path) -> Result<(), String> {
    fs::create_dir_all(directory)
        .map_err(|error| format!("failed to prepare checkpoint directory: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("failed to restrict checkpoint directory: {error}"))?;
    }
    Ok(())
}

fn write_private_atomic(directory: &Path, file_name: &str, content: &[u8]) -> Result<(), String> {
    let mut temp = NamedTempFile::new_in(directory)
        .map_err(|error| format!("failed to create checkpoint temp file: {error}"))?;
    temp.write_all(content)
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|error| format!("failed to write checkpoint backup: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("failed to restrict checkpoint backup: {error}"))?;
    }
    temp.persist(directory.join(file_name))
        .map_err(|error| format!("failed to persist checkpoint backup: {}", error.error))?;
    Ok(())
}

fn write_record(directory: &Path, record: &PersistedCheckpointNative) -> Result<(), String> {
    let bytes = serde_json::to_vec(record)
        .map_err(|error| format!("failed to encode checkpoint metadata: {error}"))?;
    write_private_atomic(
        directory,
        &format!("{}.json", record.snapshot.checkpoint_id),
        &bytes,
    )
}

fn load_records(directory: &Path) -> Result<Vec<PersistedCheckpointNative>, String> {
    let mut records = Vec::new();
    for entry in fs::read_dir(directory)
        .map_err(|error| format!("failed to inspect checkpoint directory: {error}"))?
    {
        let entry =
            entry.map_err(|error| format!("failed to inspect checkpoint entry: {error}"))?;
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let bytes = match read_bounded(&path, 64 * 1024) {
            Ok(bytes) => bytes,
            Err(error) => {
                log::warn!(
                    "Skipping unreadable checkpoint metadata {}: {error}",
                    path.display()
                );
                continue;
            }
        };
        let record: PersistedCheckpointNative = match serde_json::from_slice(&bytes) {
            Ok(record) => record,
            Err(error) => {
                log::warn!(
                    "Skipping corrupt checkpoint metadata {}: {error}",
                    path.display()
                );
                continue;
            }
        };
        if let Err(error) = validate_checkpoint_id(&record.snapshot.checkpoint_id) {
            log::warn!(
                "Skipping invalid checkpoint metadata {}: {error}",
                path.display()
            );
            continue;
        }
        records.push(record);
    }
    Ok(records)
}

fn cleanup_locked(directory: &Path, now: u64) -> Result<(), String> {
    let mut active_backups = std::collections::HashSet::new();
    for record in load_records(directory)? {
        if record.snapshot.expires_at_unix_ms <= now {
            remove_record_files(directory, &record)?;
        } else if let Some(file_name) = record.backup_file {
            active_backups.insert(file_name);
        }
    }
    for entry in fs::read_dir(directory)
        .map_err(|error| format!("failed to inspect checkpoint directory: {error}"))?
    {
        let entry =
            entry.map_err(|error| format!("failed to inspect checkpoint entry: {error}"))?;
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("bin") {
            continue;
        }
        let Some(file_name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        if !file_name.starts_with("checkpoint-") || active_backups.contains(file_name) {
            continue;
        }
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                log::warn!(
                    "Failed to remove orphan checkpoint backup {}: {error}",
                    path.display()
                );
            }
        }
    }
    Ok(())
}

fn enforce_capacity_locked(directory: &Path) -> Result<(), String> {
    let mut records = load_records(directory)?;
    records.sort_by_key(|record| record.snapshot.created_at_unix_ms);

    // Enforce per-session quota first so one high-churn session cannot crowd out
    // undo history belonging to other sessions.
    let mut counts_by_task: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    for record in &records {
        *counts_by_task
            .entry(record.snapshot.task_id.clone())
            .or_insert(0) += 1;
    }
    let mut retained = Vec::with_capacity(records.len());
    for record in records {
        let count = counts_by_task
            .get_mut(&record.snapshot.task_id)
            .expect("counted above");
        if *count > MAX_CHECKPOINTS_PER_SESSION {
            *count -= 1;
            remove_record_files(directory, &record)?;
        } else {
            retained.push(record);
        }
    }

    let mut total_bytes = retained
        .iter()
        .map(|record| record.snapshot.original_byte_length)
        .sum::<u64>();
    while retained.len() > MAX_CHECKPOINTS_TOTAL || total_bytes > MAX_CHECKPOINT_BYTES {
        let record = retained.remove(0);
        total_bytes = total_bytes.saturating_sub(record.snapshot.original_byte_length);
        remove_record_files(directory, &record)?;
    }
    Ok(())
}

fn remove_record_files(directory: &Path, record: &PersistedCheckpointNative) -> Result<(), String> {
    if let Some(file_name) = record.backup_file.as_deref() {
        validate_backup_file(file_name, &record.snapshot.checkpoint_id)?;
        match fs::remove_file(directory.join(file_name)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("failed to remove checkpoint backup: {error}")),
        }
    }
    match fs::remove_file(directory.join(format!("{}.json", record.snapshot.checkpoint_id))) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("failed to remove checkpoint metadata: {error}")),
    }
}

fn read_bounded(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| format!("failed to inspect checkpoint file: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() > limit {
        return Err("checkpoint file failed native bounds validation".into());
    }
    let mut file =
        File::open(path).map_err(|error| format!("failed to open checkpoint file: {error}"))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    std::io::Read::by_ref(&mut file)
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|error| format!("failed to read checkpoint file: {error}"))?;
    if bytes.len() as u64 > limit {
        return Err("checkpoint file exceeded the native read limit".into());
    }
    Ok(bytes)
}

fn validate_checkpoint_id(value: &str) -> Result<(), String> {
    if value.starts_with("checkpoint-")
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        Ok(())
    } else {
        Err("invalid checkpoint id".into())
    }
}

fn validate_backup_file(file_name: &str, checkpoint_id: &str) -> Result<(), String> {
    if file_name == format!("{checkpoint_id}.bin") {
        Ok(())
    } else {
        Err("checkpoint backup path is invalid".into())
    }
}

fn normalize_checkpoint_target_path(
    target_kind: CheckpointTargetKindNative,
    target_path: &str,
) -> String {
    match target_kind {
        CheckpointTargetKindNative::Local => {
            if cfg!(windows)
                || target_path.starts_with("\\\\?\\")
                || target_path.starts_with("//?/")
            {
                crate::portable_local_path(Path::new(target_path))
            } else {
                target_path.to_string()
            }
        }
        CheckpointTargetKindNative::Remote => target_path.to_string(),
    }
}

fn normalize_checkpoint_snapshot(snapshot: &mut AgentFileCheckpointNative) {
    snapshot.target_path =
        normalize_checkpoint_target_path(snapshot.target_kind, &snapshot.target_path);
}

pub(super) fn is_scratch_target_id(target_id: &str) -> bool {
    target_id.starts_with("scratch-")
}

pub(super) fn sha256_hex(content: &[u8]) -> String {
    Sha256::digest(content)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn current_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_creation_is_bounded_and_namespaced_as_call_evidence() {
        let directory = tempfile::tempdir().unwrap();
        let store = CheckpointStoreNative::default();
        let checkpoint = store
            .create(
                directory.path(),
                "task-1",
                "local-1",
                CheckpointTargetKindNative::Local,
                "config.txt",
                Some(b"before"),
                CheckpointOriginalMetadataNative::default(),
            )
            .unwrap();
        assert_eq!(checkpoint.task_id, "task-1");
        assert!(crate::storage_layout::StorageLayout::new(directory.path())
            .agent_checkpoints_dir()
            .join(format!("{}.json", checkpoint.checkpoint_id))
            .is_file());
    }

    #[test]
    fn list_load_mark_restored_and_tamper_detection_work_end_to_end() {
        let directory = tempfile::tempdir().unwrap();
        let store = CheckpointStoreNative::default();
        let cp1 = store
            .create(
                directory.path(),
                "task-a",
                "remote-1",
                CheckpointTargetKindNative::Remote,
                "/etc/nginx/nginx.conf",
                Some(b"worker_processes 1;\n"),
                CheckpointOriginalMetadataNative {
                    permissions: Some(0o644),
                    modified_unix_ms: Some(1_700_000_000_000),
                    target_scope: None,
                },
            )
            .unwrap();
        let _cp_other = store
            .create(
                directory.path(),
                "task-b",
                "remote-2",
                CheckpointTargetKindNative::Remote,
                "/etc/hosts",
                None,
                CheckpointOriginalMetadataNative::default(),
            )
            .unwrap();

        let listed = store.list_for_task(directory.path(), "task-a").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].checkpoint_id, cp1.checkpoint_id);

        let loaded = store
            .load(directory.path(), "task-a", &cp1.checkpoint_id)
            .unwrap();
        assert_eq!(
            loaded.original_bytes.as_deref(),
            Some(b"worker_processes 1;\n".as_slice())
        );
        assert_eq!(loaded.permissions, Some(0o644));

        // Cross-task load must fail closed.
        assert!(store
            .load(directory.path(), "task-b", &cp1.checkpoint_id)
            .unwrap_err()
            .contains("CHECKPOINT_NOT_FOUND"));

        let marked = store
            .mark_restored(directory.path(), "task-a", &cp1.checkpoint_id)
            .unwrap();
        assert!(marked.restored_at_unix_ms.is_some());

        // Tampering with the backup file must fail digest verification.
        let backup = crate::storage_layout::StorageLayout::new(directory.path())
            .agent_checkpoints_dir()
            .join(format!("{}.bin", cp1.checkpoint_id));
        fs::write(&backup, b"corrupted").unwrap();
        assert!(store
            .load(directory.path(), "task-a", &cp1.checkpoint_id)
            .unwrap_err()
            .contains("CHECKPOINT_CORRUPTED"));
    }

    #[test]
    fn list_for_task_excludes_historical_scratch_checkpoints() {
        let directory = tempfile::tempdir().unwrap();
        let store = CheckpointStoreNative::default();
        let workspace_cp = store
            .create(
                directory.path(),
                "task-mixed",
                "remote-1",
                CheckpointTargetKindNative::Remote,
                "/srv/app/config.toml",
                Some(b"port = 8080\n"),
                CheckpointOriginalMetadataNative::default(),
            )
            .unwrap();
        let _scratch_cp = store
            .create(
                directory.path(),
                "task-mixed",
                "scratch-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                CheckpointTargetKindNative::Remote,
                "/root/.shellspan-agent-scratch-demo/key/files/check.sh",
                None,
                CheckpointOriginalMetadataNative::default(),
            )
            .unwrap();

        let listed = store.list_for_task(directory.path(), "task-mixed").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].checkpoint_id, workspace_cp.checkpoint_id);
    }

    #[test]
    fn remove_deletes_checkpoint_and_cleanup_reclaims_orphan_backups() {
        let directory = tempfile::tempdir().unwrap();
        let store = CheckpointStoreNative::default();
        let scope = CheckpointTargetScopeNative::Local {
            cwd: Some("/tmp/project".into()),
        };
        let cp = store
            .create(
                directory.path(),
                "task-clean",
                "terminal-1",
                CheckpointTargetKindNative::Local,
                "/tmp/project/a.txt",
                Some(b"hello"),
                CheckpointOriginalMetadataNative {
                    target_scope: Some(scope.clone()),
                    ..Default::default()
                },
            )
            .unwrap();
        let loaded = store
            .load(directory.path(), "task-clean", &cp.checkpoint_id)
            .unwrap();
        assert_eq!(loaded.target_scope, Some(scope));

        let checkpoint_dir =
            crate::storage_layout::StorageLayout::new(directory.path()).agent_checkpoints_dir();
        let orphan_bin = checkpoint_dir.join("checkpoint-deadbeefdeadbeefdeadbeefdeadbeef.bin");
        fs::write(&orphan_bin, b"orphan-payload").unwrap();

        // Cross-task remove must fail closed.
        assert!(store
            .remove(directory.path(), "task-other", &cp.checkpoint_id)
            .unwrap_err()
            .contains("CHECKPOINT_NOT_FOUND"));
        assert!(checkpoint_dir
            .join(format!("{}.json", cp.checkpoint_id))
            .is_file());

        store
            .remove(directory.path(), "task-clean", &cp.checkpoint_id)
            .unwrap();
        assert!(!checkpoint_dir
            .join(format!("{}.json", cp.checkpoint_id))
            .exists());
        assert!(!checkpoint_dir
            .join(format!("{}.bin", cp.checkpoint_id))
            .exists());

        // Listing triggers cleanup, which removes orphan .bin files.
        assert!(store
            .list_for_task(directory.path(), "task-clean")
            .unwrap()
            .is_empty());
        assert!(!orphan_bin.exists());
    }

    #[test]
    fn per_session_quota_caps_one_session_without_evicting_other_sessions() {
        let directory = tempfile::tempdir().unwrap();
        let store = CheckpointStoreNative::default();
        let other = store
            .create(
                directory.path(),
                "task-other",
                "local",
                CheckpointTargetKindNative::Local,
                "/tmp/other.txt",
                Some(b"keep me"),
                CheckpointOriginalMetadataNative {
                    permissions: Some(0o600),
                    ..Default::default()
                },
            )
            .unwrap();

        for i in 0..(MAX_CHECKPOINTS_PER_SESSION + 6) {
            store
                .create(
                    directory.path(),
                    "task-busy",
                    "local",
                    CheckpointTargetKindNative::Local,
                    &format!("/tmp/file-{i}.txt"),
                    Some(b"data"),
                    CheckpointOriginalMetadataNative::default(),
                )
                .unwrap();
        }

        let busy_list = store.list_for_task(directory.path(), "task-busy").unwrap();
        assert_eq!(busy_list.len(), MAX_CHECKPOINTS_PER_SESSION);

        let other_list = store.list_for_task(directory.path(), "task-other").unwrap();
        assert_eq!(other_list.len(), 1);
        assert_eq!(other_list[0].checkpoint_id, other.checkpoint_id);
        let loaded = store
            .load(directory.path(), "task-other", &other.checkpoint_id)
            .unwrap();
        assert_eq!(loaded.permissions, Some(0o600));
    }

    #[test]
    fn cleanup_reclaimable_keeps_active_sessions_and_reclaims_ended() {
        let directory = tempfile::tempdir().unwrap();
        let store = CheckpointStoreNative::default();
        let active_cp = store
            .create(
                directory.path(),
                "sess-active",
                "local",
                CheckpointTargetKindNative::Local,
                "/tmp/project/a.txt",
                Some(b"original-active"),
                CheckpointOriginalMetadataNative::default(),
            )
            .unwrap();
        let _ended_cp = store
            .create(
                directory.path(),
                "sess-ended",
                "local",
                CheckpointTargetKindNative::Local,
                "/tmp/project/b.txt",
                Some(b"original-ended"),
                CheckpointOriginalMetadataNative::default(),
            )
            .unwrap();

        let mut active = std::collections::HashSet::new();
        active.insert("sess-active".to_string());

        let (_, total_count, reclaim_bytes, reclaim_count) = store
            .inspect_reclaimable(directory.path(), &active)
            .unwrap();
        assert_eq!(total_count, 2);
        assert_eq!(reclaim_count, 1);
        assert!(reclaim_bytes > 0);

        let (removed, freed) = store
            .cleanup_reclaimable(directory.path(), &active)
            .unwrap();
        assert_eq!(removed, 1);
        assert_eq!(freed, reclaim_bytes);

        let remaining = store
            .list_for_task(directory.path(), "sess-active")
            .unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].checkpoint_id, active_cp.checkpoint_id);
        assert!(store
            .list_for_task(directory.path(), "sess-ended")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn normalizes_windows_verbatim_local_paths_on_create_and_legacy_load() {
        let directory = tempfile::tempdir().unwrap();
        let store = CheckpointStoreNative::default();

        let drive_cp = store
            .create(
                directory.path(),
                "task-win",
                "local-1",
                CheckpointTargetKindNative::Local,
                r"\\?\C:\Users\zhengbiwen\cool-page\index.html",
                Some(b"before"),
                CheckpointOriginalMetadataNative::default(),
            )
            .unwrap();
        assert_eq!(
            drive_cp.target_path,
            "C:/Users/zhengbiwen/cool-page/index.html"
        );

        let unc_cp = store
            .create(
                directory.path(),
                "task-win",
                "local-1",
                CheckpointTargetKindNative::Local,
                r"\\?\UNC\fileserver\share\cool-page\server.js",
                None,
                CheckpointOriginalMetadataNative::default(),
            )
            .unwrap();
        assert_eq!(unc_cp.target_path, "//fileserver/share/cool-page/server.js");

        let remote_cp = store
            .create(
                directory.path(),
                "task-win",
                "remote-1",
                CheckpointTargetKindNative::Remote,
                r"/srv/app/weird\name.txt",
                Some(b"remote"),
                CheckpointOriginalMetadataNative::default(),
            )
            .unwrap();
        assert_eq!(remote_cp.target_path, r"/srv/app/weird\name.txt");

        // Simulate a legacy persisted checkpoint JSON on disk still containing `\\?\`.
        let legacy_id = "checkpoint-0123456789abcdef0123456789abcdef";
        let checkpoint_dir =
            crate::storage_layout::StorageLayout::new(directory.path()).agent_checkpoints_dir();
        let now = current_unix_ms();
        let legacy_json = serde_json::json!({
            "checkpointId": legacy_id,
            "taskId": "task-win",
            "targetId": "local-1",
            "targetKind": "local",
            "targetPath": r"\\?\C:\Users\zhengbiwen\cool-page\legacy.html",
            "originalByteLength": 0,
            "createdAtUnixMs": now.saturating_sub(1000),
            "expiresAtUnixMs": now.saturating_add(60_000),
        });
        fs::write(
            checkpoint_dir.join(format!("{legacy_id}.json")),
            serde_json::to_vec(&legacy_json).unwrap(),
        )
        .unwrap();

        let listed = store.list_for_task(directory.path(), "task-win").unwrap();
        let legacy_listed = listed
            .iter()
            .find(|item| item.checkpoint_id == legacy_id)
            .unwrap();
        assert_eq!(
            legacy_listed.target_path,
            "C:/Users/zhengbiwen/cool-page/legacy.html"
        );

        let legacy_loaded = store.load(directory.path(), "task-win", legacy_id).unwrap();
        assert_eq!(
            legacy_loaded.snapshot.target_path,
            "C:/Users/zhengbiwen/cool-page/legacy.html"
        );

        let marked = store
            .mark_restored(directory.path(), "task-win", legacy_id)
            .unwrap();
        assert_eq!(
            marked.target_path,
            "C:/Users/zhengbiwen/cool-page/legacy.html"
        );
    }
}
