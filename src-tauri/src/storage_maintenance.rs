use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::path::Path;
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::agent_runtime::AgentRuntime;
use crate::db::Database;
use crate::frontend_storage::FrontendStorage;
use crate::storage_layout::StorageLayout;

const TEMP_TERMINAL_GRACE_PERIOD: Duration = Duration::from_secs(5 * 60);
const ACTIVE_LOG_FILES: &[&str] = &["backend.log", "frontend.log"];

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub(crate) enum StorageCleanupCategory {
    RemoteOpenCache,
    TempFiles,
    Logs,
    AgentRuntimeCache,
    SandboxWorkspaces,
    DatabaseMaintenance,
}

impl StorageCleanupCategory {
    fn id(self) -> &'static str {
        match self {
            Self::RemoteOpenCache => "remoteOpenCache",
            Self::TempFiles => "tempFiles",
            Self::Logs => "logs",
            Self::AgentRuntimeCache => "agentRuntimeCache",
            Self::SandboxWorkspaces => "sandboxWorkspaces",
            Self::DatabaseMaintenance => "databaseMaintenance",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StorageCategoryStats {
    pub(crate) id: String,
    pub(crate) total_bytes: u64,
    pub(crate) reclaimable_bytes: u64,
    pub(crate) item_count: usize,
    pub(crate) reclaimable_count: usize,
    pub(crate) supported: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StorageOverview {
    pub(crate) data_dir: String,
    pub(crate) total_bytes: u64,
    pub(crate) reclaimable_bytes: u64,
    pub(crate) categories: Vec<StorageCategoryStats>,
    pub(crate) ai_sessions_bytes: u64,
    pub(crate) ai_sessions_count: usize,
    pub(crate) ai_archived_sessions_count: usize,
    pub(crate) core_data_bytes: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StorageCleanupCategoryReport {
    pub(crate) category: StorageCleanupCategory,
    pub(crate) removed_count: usize,
    pub(crate) freed_bytes: u64,
    pub(crate) skipped_count: usize,
    pub(crate) failed_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StorageCleanupReport {
    pub(crate) freed_bytes: u64,
    pub(crate) removed_count: usize,
    pub(crate) skipped_count: usize,
    pub(crate) failed_count: usize,
    pub(crate) results: Vec<StorageCleanupCategoryReport>,
}

fn dir_usage_no_follow(path: &Path) -> (u64, usize) {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return (0, 0);
    };
    if metadata.file_type().is_symlink() {
        return (0, 0);
    }
    if metadata.is_file() {
        return (metadata.len(), 1);
    }
    if !metadata.is_dir() {
        return (0, 0);
    }
    let Ok(entries) = fs::read_dir(path) else {
        return (0, 0);
    };
    let mut bytes = 0_u64;
    let mut files = 0_usize;
    for entry in entries.flatten() {
        let (entry_bytes, entry_files) = dir_usage_no_follow(&entry.path());
        bytes = bytes.saturating_add(entry_bytes);
        files = files.saturating_add(entry_files);
    }
    (bytes, files)
}

fn sqlite_wal_bytes(db_path: &Path) -> u64 {
    let mut total = 0_u64;
    let base = db_path.as_os_str().to_os_string();
    for suffix in ["-wal", "-shm"] {
        let mut candidate = base.clone();
        candidate.push(suffix);
        if let Ok(meta) = fs::symlink_metadata(Path::new(&candidate)) {
            if !meta.file_type().is_symlink() && meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn sqlite_total_bytes(db_path: &Path) -> u64 {
    let main = fs::symlink_metadata(db_path)
        .ok()
        .filter(|meta| !meta.file_type().is_symlink() && meta.is_file())
        .map(|meta| meta.len())
        .unwrap_or(0);
    main.saturating_add(sqlite_wal_bytes(db_path))
}

fn inspect_open_cache(open_cache_dir: &Path) -> StorageCategoryStats {
    let mut total_bytes = 0_u64;
    let mut item_count = 0_usize;
    if let Ok(entries) = fs::read_dir(open_cache_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let (bytes, _) = dir_usage_no_follow(&path);
            total_bytes = total_bytes.saturating_add(bytes);
            item_count = item_count.saturating_add(1);
        }
    }
    StorageCategoryStats {
        id: StorageCleanupCategory::RemoteOpenCache.id().into(),
        total_bytes,
        reclaimable_bytes: total_bytes,
        item_count,
        reclaimable_count: item_count,
        supported: true,
    }
}

fn cleanup_open_cache(open_cache_dir: &Path) -> StorageCleanupCategoryReport {
    let mut removed_count = 0_usize;
    let mut freed_bytes = 0_u64;
    let mut skipped_count = 0_usize;
    let mut failed_count = 0_usize;

    if let Ok(entries) = fs::read_dir(open_cache_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                skipped_count = skipped_count.saturating_add(1);
                continue;
            }
            let (bytes, _) = dir_usage_no_follow(&path);
            let result = if meta.is_dir() {
                fs::remove_dir_all(&path)
            } else {
                fs::remove_file(&path)
            };
            match result {
                Ok(()) => {
                    removed_count = removed_count.saturating_add(1);
                    freed_bytes = freed_bytes.saturating_add(bytes);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                    skipped_count = skipped_count.saturating_add(1);
                }
                Err(_) => {
                    failed_count = failed_count.saturating_add(1);
                }
            }
        }
    }

    StorageCleanupCategoryReport {
        category: StorageCleanupCategory::RemoteOpenCache,
        removed_count,
        freed_bytes,
        skipped_count,
        failed_count,
    }
}

fn entry_is_stale_temp(path: &Path, now: SystemTime, grace: Duration) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return false;
    }
    let modified_stale = meta
        .modified()
        .ok()
        .and_then(|modified| now.duration_since(modified).ok())
        .is_some_and(|age| age >= grace);
    if !modified_stale {
        return false;
    }
    if meta.is_dir() {
        let Ok(entries) = fs::read_dir(path) else {
            return false;
        };
        for child in entries.flatten() {
            if !entry_is_stale_temp(&child.path(), now, grace) {
                return false;
            }
        }
    }
    true
}

fn inspect_tmp_terminal(tmp_terminal_dir: &Path, now: SystemTime) -> (u64, usize, u64, usize) {
    let mut total_bytes = 0_u64;
    let mut total_count = 0_usize;
    let mut reclaimable_bytes = 0_u64;
    let mut reclaimable_count = 0_usize;

    if let Ok(entries) = fs::read_dir(tmp_terminal_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let (bytes, _) = dir_usage_no_follow(&path);
            total_bytes = total_bytes.saturating_add(bytes);
            total_count = total_count.saturating_add(1);
            if entry_is_stale_temp(&path, now, TEMP_TERMINAL_GRACE_PERIOD) {
                reclaimable_bytes = reclaimable_bytes.saturating_add(bytes);
                reclaimable_count = reclaimable_count.saturating_add(1);
            }
        }
    }
    (
        total_bytes,
        total_count,
        reclaimable_bytes,
        reclaimable_count,
    )
}

fn cleanup_tmp_terminal(tmp_terminal_dir: &Path, now: SystemTime) -> (usize, u64, usize, usize) {
    let mut removed_count = 0_usize;
    let mut freed_bytes = 0_u64;
    let mut skipped_count = 0_usize;
    let mut failed_count = 0_usize;

    if let Ok(entries) = fs::read_dir(tmp_terminal_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink()
                || !entry_is_stale_temp(&path, now, TEMP_TERMINAL_GRACE_PERIOD)
            {
                skipped_count = skipped_count.saturating_add(1);
                continue;
            }
            let (bytes, _) = dir_usage_no_follow(&path);
            let result = if meta.is_dir() {
                fs::remove_dir_all(&path)
            } else {
                fs::remove_file(&path)
            };
            match result {
                Ok(()) => {
                    removed_count = removed_count.saturating_add(1);
                    freed_bytes = freed_bytes.saturating_add(bytes);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                    skipped_count = skipped_count.saturating_add(1);
                }
                Err(_) => {
                    failed_count = failed_count.saturating_add(1);
                }
            }
        }
    }
    (removed_count, freed_bytes, skipped_count, failed_count)
}

fn is_managed_log_file(name: &str) -> bool {
    (name.starts_with("backend") || name.starts_with("frontend")) && name.contains(".log")
}

fn is_session_recovery_evidence_file(name: &str) -> bool {
    !name.ends_with(".jsonl") && (name.contains(".corrupt-") || name.contains(".bad-tail-"))
}

fn session_jsonl_usage(dir: &Path) -> u64 {
    let mut total = 0_u64;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            total = total.saturating_add(meta.len());
        }
    }
    total
}

fn inspect_session_recovery_evidence(sessions_dir: &Path, archives_dir: &Path) -> (u64, usize) {
    let mut total_bytes = 0_u64;
    let mut item_count = 0_usize;

    for dir in [sessions_dir, archives_dir] {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if !is_session_recovery_evidence_file(name) {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            total_bytes = total_bytes.saturating_add(meta.len());
            item_count = item_count.saturating_add(1);
        }
    }

    (total_bytes, item_count)
}

fn cleanup_session_recovery_evidence(
    sessions_dir: &Path,
    archives_dir: &Path,
) -> (usize, u64, usize, usize) {
    let mut removed_count = 0_usize;
    let mut freed_bytes = 0_u64;
    let mut skipped_count = 0_usize;
    let mut failed_count = 0_usize;

    for dir in [sessions_dir, archives_dir] {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if !is_session_recovery_evidence_file(name) {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let size = meta.len();
            match fs::remove_file(&path) {
                Ok(()) => {
                    removed_count = removed_count.saturating_add(1);
                    freed_bytes = freed_bytes.saturating_add(size);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                    skipped_count = skipped_count.saturating_add(1);
                }
                Err(_) => {
                    failed_count = failed_count.saturating_add(1);
                }
            }
        }
    }

    (removed_count, freed_bytes, skipped_count, failed_count)
}

fn inspect_logs(logs_dir: &Path) -> StorageCategoryStats {
    let mut total_bytes = 0_u64;
    let mut item_count = 0_usize;
    let mut reclaimable_bytes = 0_u64;
    let mut reclaimable_count = 0_usize;

    if let Ok(entries) = fs::read_dir(logs_dir) {
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if !is_managed_log_file(name) {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let size = meta.len();
            total_bytes = total_bytes.saturating_add(size);
            item_count = item_count.saturating_add(1);
            let is_active = ACTIVE_LOG_FILES.contains(&name);
            if !is_active || size > 0 {
                reclaimable_bytes = reclaimable_bytes.saturating_add(size);
                reclaimable_count = reclaimable_count.saturating_add(1);
            }
        }
    }

    StorageCategoryStats {
        id: StorageCleanupCategory::Logs.id().into(),
        total_bytes,
        reclaimable_bytes,
        item_count,
        reclaimable_count,
        supported: true,
    }
}

fn cleanup_logs(logs_dir: &Path) -> StorageCleanupCategoryReport {
    let mut removed_count = 0_usize;
    let mut freed_bytes = 0_u64;
    let mut skipped_count = 0_usize;
    let mut failed_count = 0_usize;

    if let Ok(entries) = fs::read_dir(logs_dir) {
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if !is_managed_log_file(name) {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let size = meta.len();
            if ACTIVE_LOG_FILES.contains(&name) {
                if size == 0 {
                    continue;
                }
                match OpenOptions::new().write(true).open(&path) {
                    Ok(file) => match file.set_len(0) {
                        Ok(()) => {
                            removed_count = removed_count.saturating_add(1);
                            freed_bytes = freed_bytes.saturating_add(size);
                        }
                        Err(_) => {
                            skipped_count = skipped_count.saturating_add(1);
                        }
                    },
                    Err(_) => {
                        skipped_count = skipped_count.saturating_add(1);
                    }
                }
            } else {
                match fs::remove_file(&path) {
                    Ok(()) => {
                        removed_count = removed_count.saturating_add(1);
                        freed_bytes = freed_bytes.saturating_add(size);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                        skipped_count = skipped_count.saturating_add(1);
                    }
                    Err(_) => {
                        failed_count = failed_count.saturating_add(1);
                    }
                }
            }
        }
    }

    StorageCleanupCategoryReport {
        category: StorageCleanupCategory::Logs,
        removed_count,
        freed_bytes,
        skipped_count,
        failed_count,
    }
}

fn inspect_sandbox_workspaces(
    data_dir: &Path,
    runtime: &AgentRuntime,
) -> Result<StorageCategoryStats, String> {
    #[cfg(target_os = "macos")]
    {
        let active_cwds =
            runtime.active_local_sandbox_cwds(crate::agent_runtime::LocalSandboxKind::MacNono)?;
        let stats = crate::agent_runtime::mac_sandbox::storage_stats(data_dir, &active_cwds);
        Ok(StorageCategoryStats {
            id: StorageCleanupCategory::SandboxWorkspaces.id().into(),
            total_bytes: stats.total_bytes,
            reclaimable_bytes: stats.reclaimable_bytes,
            item_count: stats.total_count,
            reclaimable_count: stats.reclaimable_count,
            supported: true,
        })
    }
    #[cfg(windows)]
    {
        let active_cwds = runtime.active_local_sandbox_cwds(
            crate::agent_runtime::LocalSandboxKind::WindowsAppContainer,
        )?;
        let stats = crate::agent_runtime::windows_sandbox::storage_stats(data_dir, &active_cwds);
        Ok(StorageCategoryStats {
            id: StorageCleanupCategory::SandboxWorkspaces.id().into(),
            total_bytes: stats.total_bytes,
            reclaimable_bytes: stats.reclaimable_bytes,
            item_count: stats.total_count,
            reclaimable_count: stats.reclaimable_count,
            supported: true,
        })
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (data_dir, runtime);
        Ok(StorageCategoryStats {
            id: StorageCleanupCategory::SandboxWorkspaces.id().into(),
            total_bytes: 0,
            reclaimable_bytes: 0,
            item_count: 0,
            reclaimable_count: 0,
            supported: false,
        })
    }
}

fn cleanup_sandbox_workspaces(
    data_dir: &Path,
    runtime: &AgentRuntime,
) -> Result<StorageCleanupCategoryReport, String> {
    #[cfg(target_os = "macos")]
    {
        let active_cwds =
            runtime.active_local_sandbox_cwds(crate::agent_runtime::LocalSandboxKind::MacNono)?;
        let report = crate::agent_runtime::mac_sandbox::cleanup_reclaimable_workspaces(
            data_dir,
            &active_cwds,
        );
        Ok(StorageCleanupCategoryReport {
            category: StorageCleanupCategory::SandboxWorkspaces,
            removed_count: report.removed_count,
            freed_bytes: report.freed_bytes,
            skipped_count: 0,
            failed_count: report.failed_count,
        })
    }
    #[cfg(windows)]
    {
        let active_cwds = runtime.active_local_sandbox_cwds(
            crate::agent_runtime::LocalSandboxKind::WindowsAppContainer,
        )?;
        let report = crate::agent_runtime::windows_sandbox::cleanup_reclaimable_workspaces(
            data_dir,
            &active_cwds,
        );
        Ok(StorageCleanupCategoryReport {
            category: StorageCleanupCategory::SandboxWorkspaces,
            removed_count: report.removed_count,
            freed_bytes: report.freed_bytes,
            skipped_count: 0,
            failed_count: report.failed_count,
        })
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (data_dir, runtime);
        Ok(StorageCleanupCategoryReport {
            category: StorageCleanupCategory::SandboxWorkspaces,
            removed_count: 0,
            freed_bytes: 0,
            skipped_count: 0,
            failed_count: 0,
        })
    }
}

fn inspect_overview_blocking(
    layout: &StorageLayout,
    runtime: &AgentRuntime,
) -> Result<StorageOverview, String> {
    let now = SystemTime::now();
    let open_cache = inspect_open_cache(&layout.open_cache_dir());

    let (term_total, term_count, term_reclaim, term_reclaim_count) =
        inspect_tmp_terminal(&layout.tmp_terminal_dir(), now);
    let (agent_tmp_total, agent_tmp_count, agent_tmp_reclaim, agent_tmp_reclaim_count) =
        runtime.inspect_agent_temp_storage()?;
    let temp_files = StorageCategoryStats {
        id: StorageCleanupCategory::TempFiles.id().into(),
        total_bytes: term_total.saturating_add(agent_tmp_total),
        reclaimable_bytes: term_reclaim.saturating_add(agent_tmp_reclaim),
        item_count: term_count.saturating_add(agent_tmp_count),
        reclaimable_count: term_reclaim_count.saturating_add(agent_tmp_reclaim_count),
        supported: true,
    };

    let logs = inspect_logs(&layout.logs_dir());

    let (rt_total, rt_count, rt_reclaim, rt_reclaim_count) =
        runtime.inspect_runtime_cache_storage()?;
    let (ev_bytes, ev_count) = inspect_session_recovery_evidence(
        &layout.agent_sessions_dir(),
        &layout.agent_archives_dir(),
    );
    let agent_runtime_cache = StorageCategoryStats {
        id: StorageCleanupCategory::AgentRuntimeCache.id().into(),
        total_bytes: rt_total.saturating_add(ev_bytes),
        reclaimable_bytes: rt_reclaim.saturating_add(ev_bytes),
        item_count: rt_count.saturating_add(ev_count),
        reclaimable_count: rt_reclaim_count.saturating_add(ev_count),
        supported: true,
    };

    let sandbox_workspaces = inspect_sandbox_workspaces(layout.root(), runtime)?;

    let (settled_count, journal_bytes) = runtime.settled_terminal_submission_stats()?;
    let main_db_path = layout.main_db_path();
    let frontend_db_path = layout.frontend_state_db_path();
    let db_total_bytes = journal_bytes
        .saturating_add(sqlite_total_bytes(&main_db_path))
        .saturating_add(sqlite_total_bytes(&frontend_db_path));
    let db_reclaimable_bytes = sqlite_wal_bytes(&main_db_path)
        .saturating_add(sqlite_wal_bytes(&frontend_db_path))
        .saturating_add(if settled_count > 0 { journal_bytes } else { 0 });
    let database_maintenance = StorageCategoryStats {
        id: StorageCleanupCategory::DatabaseMaintenance.id().into(),
        total_bytes: db_total_bytes,
        reclaimable_bytes: db_reclaimable_bytes,
        item_count: settled_count,
        reclaimable_count: settled_count,
        supported: true,
    };

    let reclaimable_bytes = open_cache
        .reclaimable_bytes
        .saturating_add(temp_files.reclaimable_bytes)
        .saturating_add(logs.reclaimable_bytes)
        .saturating_add(agent_runtime_cache.reclaimable_bytes)
        .saturating_add(sandbox_workspaces.reclaimable_bytes);

    let sessions_bytes = session_jsonl_usage(&layout.agent_sessions_dir());
    let archives_bytes = session_jsonl_usage(&layout.agent_archives_dir());
    let ai_sessions_bytes = sessions_bytes.saturating_add(archives_bytes);
    let (ai_sessions_count, ai_archived_sessions_count) = runtime.session_storage_counts()?;

    let (data_bytes, _) = dir_usage_no_follow(&layout.data_dir());
    let (skills_bytes, _) = dir_usage_no_follow(&layout.skills_dir());
    let core_data_bytes = data_bytes.saturating_add(skills_bytes);

    let (total_bytes, _) = dir_usage_no_follow(layout.root());

    Ok(StorageOverview {
        data_dir: crate::path_utils::portable_local_path(layout.root()),
        total_bytes,
        reclaimable_bytes,
        categories: vec![
            open_cache,
            temp_files,
            logs,
            agent_runtime_cache,
            sandbox_workspaces,
            database_maintenance,
        ],
        ai_sessions_bytes,
        ai_sessions_count,
        ai_archived_sessions_count,
        core_data_bytes,
    })
}

fn cleanup_categories_blocking(
    layout: &StorageLayout,
    database: &Database,
    frontend_storage: &FrontendStorage,
    runtime: &AgentRuntime,
    categories: Vec<StorageCleanupCategory>,
) -> Result<StorageCleanupReport, String> {
    let mut seen = HashSet::new();
    let mut results = Vec::new();
    let mut total_freed = 0_u64;
    let mut total_removed = 0_usize;
    let mut total_skipped = 0_usize;
    let mut total_failed = 0_usize;

    for category in categories {
        if !seen.insert(category) {
            continue;
        }
        let report = match category {
            StorageCleanupCategory::RemoteOpenCache => cleanup_open_cache(&layout.open_cache_dir()),
            StorageCleanupCategory::TempFiles => {
                let now = SystemTime::now();
                let (t_removed, t_freed, t_skipped, t_failed) =
                    cleanup_tmp_terminal(&layout.tmp_terminal_dir(), now);
                let (a_removed, a_freed, a_skipped) = runtime.cleanup_agent_temp_storage()?;
                StorageCleanupCategoryReport {
                    category,
                    removed_count: t_removed.saturating_add(a_removed),
                    freed_bytes: t_freed.saturating_add(a_freed),
                    skipped_count: t_skipped.saturating_add(a_skipped),
                    failed_count: t_failed,
                }
            }
            StorageCleanupCategory::Logs => cleanup_logs(&layout.logs_dir()),
            StorageCleanupCategory::AgentRuntimeCache => {
                let (removed_count, freed_bytes) = runtime.cleanup_runtime_cache()?;
                let (ev_removed, ev_freed, ev_skipped, ev_failed) =
                    cleanup_session_recovery_evidence(
                        &layout.agent_sessions_dir(),
                        &layout.agent_archives_dir(),
                    );
                StorageCleanupCategoryReport {
                    category,
                    removed_count: removed_count.saturating_add(ev_removed),
                    freed_bytes: freed_bytes.saturating_add(ev_freed),
                    skipped_count: ev_skipped,
                    failed_count: ev_failed,
                }
            }
            StorageCleanupCategory::SandboxWorkspaces => {
                cleanup_sandbox_workspaces(layout.root(), runtime)?
            }
            StorageCleanupCategory::DatabaseMaintenance => {
                let (pruned_rows, journal_freed) = runtime.prune_settled_terminal_submissions()?;
                let main_freed = database.compact(&layout.main_db_path())?;
                let frontend_freed = frontend_storage.compact(&layout.frontend_state_db_path())?;
                StorageCleanupCategoryReport {
                    category,
                    removed_count: pruned_rows,
                    freed_bytes: journal_freed
                        .saturating_add(main_freed)
                        .saturating_add(frontend_freed),
                    skipped_count: 0,
                    failed_count: 0,
                }
            }
        };
        total_freed = total_freed.saturating_add(report.freed_bytes);
        total_removed = total_removed.saturating_add(report.removed_count);
        total_skipped = total_skipped.saturating_add(report.skipped_count);
        total_failed = total_failed.saturating_add(report.failed_count);
        results.push(report);
    }

    Ok(StorageCleanupReport {
        freed_bytes: total_freed,
        removed_count: total_removed,
        skipped_count: total_skipped,
        failed_count: total_failed,
        results,
    })
}

fn resolve_storage_layout(app: &AppHandle) -> Result<StorageLayout, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("failed to resolve ShellSpan home directory: {error}"))?;
    Ok(StorageLayout::for_home(&home))
}

#[tauri::command]
pub(crate) async fn storage_get_overview(
    app: AppHandle,
    runtime: State<'_, AgentRuntime>,
) -> Result<StorageOverview, String> {
    let layout = resolve_storage_layout(&app)?;
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || inspect_overview_blocking(&layout, &runtime))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn storage_cleanup(
    app: AppHandle,
    database: State<'_, Database>,
    frontend_storage: State<'_, FrontendStorage>,
    runtime: State<'_, AgentRuntime>,
    categories: Vec<StorageCleanupCategory>,
) -> Result<StorageCleanupReport, String> {
    if categories.is_empty() {
        return Ok(StorageCleanupReport {
            freed_bytes: 0,
            removed_count: 0,
            skipped_count: 0,
            failed_count: 0,
            results: Vec::new(),
        });
    }
    let layout = resolve_storage_layout(&app)?;
    let database = database.inner().clone();
    let frontend_storage = frontend_storage.inner().clone();
    let runtime = runtime.inner().clone();
    tokio::task::spawn_blocking(move || {
        cleanup_categories_blocking(&layout, &database, &frontend_storage, &runtime, categories)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn storage_open_data_dir(app: AppHandle) -> Result<(), String> {
    let layout = resolve_storage_layout(&app)?;
    let root = layout.root().to_path_buf();
    tokio::task::spawn_blocking(move || {
        fs::create_dir_all(&root)
            .map_err(|error| format!("failed to prepare data dir: {error}"))?;
        let canonical = fs::canonicalize(&root)
            .map_err(|error| format!("failed to resolve data dir: {error}"))?;
        crate::commands::open_path(crate::path_utils::portable_local_path(&canonical))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_runtime::AgentArtifactStore;
    use crate::terminal_command::journal::SubmissionJournal;
    use crate::terminal_command::state::CommandIdentity;

    #[cfg(unix)]
    #[test]
    fn open_cache_scan_and_cleanup_do_not_follow_symlinks() {
        use std::os::unix::fs::symlink;

        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.txt");
        fs::write(&secret, vec![b's'; 4096]).unwrap();

        let root = tempfile::tempdir().unwrap();
        let layout = StorageLayout::new(root.path());
        let open_cache = layout.open_cache_dir();
        fs::create_dir_all(open_cache.join("entry-1")).unwrap();
        fs::write(open_cache.join("entry-1/file.txt"), b"cached").unwrap();
        symlink(&secret, open_cache.join("escape-link")).unwrap();

        let stats = inspect_open_cache(&open_cache);
        assert_eq!(stats.total_bytes, 6);
        assert_eq!(stats.item_count, 1);

        let report = cleanup_open_cache(&open_cache);
        assert_eq!(report.removed_count, 1);
        assert_eq!(report.freed_bytes, 6);
        assert_eq!(report.skipped_count, 1);
        assert!(secret.is_file(), "symlink target must remain untouched");
        assert!(!open_cache.join("entry-1").exists());
    }

    #[test]
    fn logs_cleanup_removes_rotated_and_truncates_active_for_log_reader() {
        let root = tempfile::tempdir().unwrap();
        let layout = StorageLayout::new(root.path());
        let logs = layout.logs_dir();
        fs::create_dir_all(&logs).unwrap();

        let active = logs.join("backend.log");
        let rotated = logs.join("backend_2026-01-01.log");
        let unrelated = logs.join("notes.txt");
        fs::write(&active, b"line1\nline2\n").unwrap();
        fs::write(&rotated, b"old-rotated-log").unwrap();
        fs::write(&unrelated, b"keep-me").unwrap();

        let initial_chunk = crate::log_reader::read_chunk(&logs, "backend.log", None).unwrap();
        let initial_json = serde_json::to_value(&initial_chunk).unwrap();
        let cursor: crate::log_reader::LogCursor =
            serde_json::from_value(initial_json["cursor"].clone()).unwrap();

        let stats = inspect_logs(&logs);
        assert_eq!(stats.item_count, 2);
        assert_eq!(stats.total_bytes, 12 + 15);
        assert_eq!(stats.reclaimable_bytes, 12 + 15);

        let report = cleanup_logs(&logs);
        assert_eq!(report.removed_count, 2);
        assert_eq!(report.freed_bytes, 12 + 15);
        assert!(active.is_file());
        assert_eq!(fs::metadata(&active).unwrap().len(), 0);
        assert!(!rotated.exists());
        assert!(unrelated.is_file());

        fs::write(&active, b"fresh\n").unwrap();
        let after_chunk =
            crate::log_reader::read_chunk(&logs, "backend.log", Some(cursor)).unwrap();
        let after_json = serde_json::to_value(&after_chunk).unwrap();
        assert_eq!(after_json["reset"], serde_json::json!(true));
        assert_eq!(after_json["content"], serde_json::json!("fresh\n"));
    }

    #[test]
    fn tmp_terminal_cleanup_respects_active_grace_period() {
        let root = tempfile::tempdir().unwrap();
        let layout = StorageLayout::new(root.path());
        let tmp_dir = layout.tmp_terminal_dir();
        fs::create_dir_all(&tmp_dir).unwrap();
        let recent = tmp_dir.join("active-bootstrap.ps1");
        fs::write(&recent, b"running").unwrap();

        let now = SystemTime::now();
        let (total, count, reclaim, reclaim_count) = inspect_tmp_terminal(&tmp_dir, now);
        assert_eq!(total, 7);
        assert_eq!(count, 1);
        assert_eq!(reclaim, 0);
        assert_eq!(reclaim_count, 0);

        let (removed, freed, skipped, failed) = cleanup_tmp_terminal(&tmp_dir, now);
        assert_eq!((removed, freed, skipped, failed), (0, 0, 1, 0));
        assert!(recent.is_file());

        let future = now + TEMP_TERMINAL_GRACE_PERIOD + Duration::from_secs(10);
        let (removed2, freed2, skipped2, failed2) = cleanup_tmp_terminal(&tmp_dir, future);
        assert_eq!((removed2, freed2, skipped2, failed2), (1, 7, 0, 0));
        assert!(!recent.exists());
    }

    #[test]
    fn submission_journal_prune_settled_preserves_unresolved_rows() {
        let root = tempfile::tempdir().unwrap();
        let journal = SubmissionJournal::unconfigured();
        journal.configure(root.path()).unwrap();

        let settled_id = CommandIdentity {
            terminal_session_id: "term-1".into(),
            terminal_generation: 1,
            lease_id: "lease-1".into(),
            lease_generation: 1,
            agent_session_id: "sess-1".into(),
            task_id: "task-1".into(),
            operation_id: "op-1".into(),
            command_id: "cmd-1".into(),
            source_revision: 1,
        };
        let active_id = CommandIdentity {
            terminal_session_id: "term-1".into(),
            terminal_generation: 1,
            lease_id: "lease-1".into(),
            lease_generation: 1,
            agent_session_id: "sess-1".into(),
            task_id: "task-1".into(),
            operation_id: "op-2".into(),
            command_id: "cmd-2".into(),
            source_revision: 1,
        };

        journal.record(&settled_id).unwrap();
        journal.record(&active_id).unwrap();
        journal.settle(&settled_id).unwrap();

        let (settled_count, bytes) = journal.settled_stats().unwrap();
        assert_eq!(settled_count, 1);
        assert!(bytes > 0);

        let (deleted, _) = journal.prune_settled().unwrap();
        assert_eq!(deleted, 1);

        let (settled_after, _) = journal.settled_stats().unwrap();
        assert_eq!(settled_after, 0);
        let unresolved = journal.unresolved().unwrap();
        assert_eq!(unresolved.len(), 1);
        assert_eq!(unresolved[0].identity, active_id);
    }

    #[test]
    fn immediate_artifact_cleanup_keeps_referenced_and_reclaims_orphans() {
        let root = tempfile::tempdir().unwrap();
        let store = AgentArtifactStore::default();
        store.configure(root.path()).unwrap();

        let kept = store
            .store_text("sess-a", "log", "kept", "keep-this-content")
            .unwrap();
        let orphan = store
            .store_text("sess-b", "log", "orphan", "orphan-content-data")
            .unwrap();

        let mut referenced = HashSet::new();
        referenced.insert(("sess-a".to_string(), kept.artifact_id.clone()));

        let (total_bytes, total_count, reclaim_bytes, reclaim_count) =
            store.inspect_storage(&referenced).unwrap();
        assert_eq!(total_count, 2);
        assert_eq!(reclaim_count, 1);
        assert!(total_bytes > reclaim_bytes && reclaim_bytes > 0);

        let (removed, freed) = store.cleanup_unreferenced_immediate(&referenced).unwrap();
        assert_eq!(removed, 1);
        assert_eq!(freed, reclaim_bytes);
        assert_eq!(
            store.verify("sess-a", &kept).unwrap(),
            crate::agent_runtime::AgentArtifactIntegrity::Verified
        );
        assert_eq!(
            store.verify("sess-b", &orphan).unwrap(),
            crate::agent_runtime::AgentArtifactIntegrity::Missing
        );
    }

    #[test]
    fn session_recovery_evidence_is_excluded_from_session_bytes_and_reclaimable() {
        let root = tempfile::tempdir().unwrap();
        let layout = StorageLayout::new(root.path());
        let sessions = layout.agent_sessions_dir();
        let archives = layout.agent_archives_dir();
        fs::create_dir_all(&sessions).unwrap();
        fs::create_dir_all(&archives).unwrap();

        let valid_session = sessions.join("session-live.jsonl");
        let valid_archive = archives.join("session-old.jsonl");
        let corrupt_session = sessions.join("session-bad.jsonl.corrupt-abc123");
        let bad_tail = archives.join("session-tail.jsonl.bad-tail-def456");
        let ds_store = sessions.join(".DS_Store");

        fs::write(&valid_session, b"{\"ok\":true}\n").unwrap();
        fs::write(&valid_archive, b"{\"archived\":true}\n").unwrap();
        fs::write(&corrupt_session, vec![b'x'; 2048]).unwrap();
        fs::write(&bad_tail, vec![b'y'; 512]).unwrap();
        fs::write(&ds_store, vec![b'z'; 128]).unwrap();

        assert_eq!(
            session_jsonl_usage(&sessions).saturating_add(session_jsonl_usage(&archives)),
            12 + 18
        );

        let (ev_bytes, ev_count) = inspect_session_recovery_evidence(&sessions, &archives);
        assert_eq!(ev_count, 2);
        assert_eq!(ev_bytes, 2048 + 512);

        let (removed, freed, skipped, failed) =
            cleanup_session_recovery_evidence(&sessions, &archives);
        assert_eq!((removed, freed, skipped, failed), (2, 2048 + 512, 0, 0));
        assert!(valid_session.is_file());
        assert!(valid_archive.is_file());
        assert!(ds_store.is_file());
        assert!(!corrupt_session.exists());
        assert!(!bad_tail.exists());

        assert_eq!(
            inspect_session_recovery_evidence(&sessions, &archives),
            (0, 0)
        );
    }

    #[test]
    fn compact_preserves_core_database_and_frontend_preferences() {
        let root = tempfile::tempdir().unwrap();
        let layout = StorageLayout::new(root.path());

        let db = Database::open(&layout.main_db_path()).unwrap();
        db.save_preferences(&[("test.key".into(), "\"keep\"".into())])
            .unwrap();
        let _ = db.compact(&layout.main_db_path()).unwrap();
        let prefs = db.load_preferences().unwrap();
        assert!(prefs
            .iter()
            .any(|(k, v)| k == "test.key" && v == "\"keep\""));

        let fe = FrontendStorage::open(root.path()).unwrap();
        fe.save_preferences(vec![(
            "shellspan.agentWorkspace.split".into(),
            "0.5".into(),
        )])
        .unwrap();
        let _ = fe.compact(&layout.frontend_state_db_path()).unwrap();
        let fe_prefs = fe.preferences().unwrap();
        assert_eq!(
            fe_prefs,
            vec![("shellspan.agentWorkspace.split".into(), "0.5".into())]
        );
    }
}
