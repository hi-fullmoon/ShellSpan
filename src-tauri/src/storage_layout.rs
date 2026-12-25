#[cfg(any(target_os = "windows", test))]
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "windows", test))]
use std::time::{Duration, SystemTime};

pub(crate) const TERMINAL_JOURNAL_INITIALIZED_FILE: &str = "terminal-journal.init";

#[cfg(any(target_os = "windows", test))]
const STAGING_ENTRY_GRACE_PERIOD: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StorageLayout {
    root: PathBuf,
}

impl StorageLayout {
    pub(crate) fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub(crate) fn for_home(home_dir: &Path) -> Self {
        Self::new(crate::shellspan_data_dir(home_dir))
    }

    #[allow(dead_code)]
    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn models_config_path(&self) -> PathBuf {
        self.root.join("models.json")
    }

    pub(crate) fn models_schema_path(&self) -> PathBuf {
        self.cache_dir().join("models.schema.json")
    }

    pub(crate) fn data_dir(&self) -> PathBuf {
        self.root.join("data")
    }

    pub(crate) fn main_db_path(&self) -> PathBuf {
        self.data_dir().join(crate::db::DATABASE_FILE_NAME)
    }

    pub(crate) fn frontend_state_db_path(&self) -> PathBuf {
        self.data_dir().join(crate::frontend_storage::DATABASE_NAME)
    }

    pub(crate) fn known_hosts_path(&self) -> PathBuf {
        self.data_dir().join("known_hosts")
    }

    pub(crate) fn terminal_journal_path(&self) -> PathBuf {
        self.data_dir().join("terminal-journal.db")
    }

    pub(crate) fn terminal_journal_initialized_path(&self) -> PathBuf {
        self.data_dir().join(TERMINAL_JOURNAL_INITIALIZED_FILE)
    }

    #[allow(dead_code)]
    pub(crate) fn petdex_messages_path(&self) -> PathBuf {
        self.data_dir().join("petdex.json")
    }

    #[allow(dead_code)]
    pub(crate) fn petdex_lock_path(&self) -> PathBuf {
        self.data_dir().join(".petdex.lock")
    }

    pub(crate) fn agent_dir(&self) -> PathBuf {
        self.root.join("agent")
    }

    pub(crate) fn agent_sessions_dir(&self) -> PathBuf {
        self.agent_dir().join("sessions")
    }

    pub(crate) fn agent_archives_dir(&self) -> PathBuf {
        self.agent_dir().join("archives")
    }

    pub(crate) fn agent_images_dir(&self) -> PathBuf {
        self.agent_dir().join("images")
    }

    pub(crate) fn agent_artifacts_dir(&self) -> PathBuf {
        self.agent_dir().join("artifacts")
    }

    pub(crate) fn agent_checkpoints_dir(&self) -> PathBuf {
        self.agent_dir().join("checkpoints")
    }

    pub(crate) fn agent_scratch_dir(&self) -> PathBuf {
        self.agent_dir().join("scratch")
    }

    pub(crate) fn cache_dir(&self) -> PathBuf {
        self.root.join("cache")
    }

    #[allow(dead_code)]
    pub(crate) fn conpty_cache_dir(&self) -> PathBuf {
        self.cache_dir().join("conpty")
    }

    #[allow(dead_code)]
    pub(crate) fn editors_cache_dir(&self) -> PathBuf {
        self.cache_dir().join("editors")
    }

    pub(crate) fn open_cache_dir(&self) -> PathBuf {
        self.cache_dir().join("open")
    }

    pub(crate) fn sandboxes_dir(&self) -> PathBuf {
        self.root.join("sandboxes")
    }

    #[allow(dead_code)]
    pub(crate) fn legacy_windows_sandboxes_dir(&self) -> PathBuf {
        self.root.join("windows-agent-workspaces")
    }

    pub(crate) fn tmp_dir(&self) -> PathBuf {
        self.root.join("tmp")
    }

    pub(crate) fn tmp_agent_dir(&self) -> PathBuf {
        self.tmp_dir().join("agent")
    }

    pub(crate) fn tmp_terminal_dir(&self) -> PathBuf {
        self.tmp_dir().join("terminal")
    }

    pub(crate) fn skills_dir(&self) -> PathBuf {
        self.root.join("skills")
    }

    pub(crate) fn logs_dir(&self) -> PathBuf {
        self.root.join("logs")
    }
}

/// Best-effort pruning for content-addressed binary/module unpack caches.
/// Keeps `active_entry` and recent staging directories intact, removes older
/// versioned directories without following symlinks, and silently skips locked
/// entries (such as a DLL still loaded by another running session on Windows).
#[cfg(any(target_os = "windows", test))]
pub(crate) fn prune_stale_hashed_cache_entries(
    parent: &Path,
    active_entry: &str,
    staging_prefix: &str,
) {
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if name == active_entry {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if name.starts_with(staging_prefix) {
            let is_stale = metadata
                .modified()
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age >= STAGING_ENTRY_GRACE_PERIOD);
            if !is_stale {
                continue;
            }
        }
        let file_type = metadata.file_type();
        if file_type.is_symlink() {
            if fs::remove_file(&path).is_err() {
                let _ = fs::remove_dir(&path);
            }
        } else if file_type.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_layout_groups_paths_by_lifecycle() {
        let root = Path::new("/tmp/shellspan-root");
        let layout = StorageLayout::new(root);

        assert_eq!(layout.data_dir(), root.join("data"));
        assert_eq!(layout.main_db_path(), root.join("data").join("main.db"));
        assert_eq!(
            layout.frontend_state_db_path(),
            root.join("data").join("ui-state.db")
        );
        assert_eq!(layout.known_hosts_path(), root.join("data/known_hosts"));
        assert_eq!(
            layout.terminal_journal_path(),
            root.join("data/terminal-journal.db")
        );
        assert_eq!(
            layout.terminal_journal_initialized_path(),
            root.join("data/terminal-journal.init")
        );
        assert_eq!(layout.petdex_messages_path(), root.join("data/petdex.json"));
        assert_eq!(layout.petdex_lock_path(), root.join("data/.petdex.lock"));
        assert_eq!(layout.agent_dir(), root.join("agent"));
        assert_eq!(
            layout.agent_checkpoints_dir(),
            root.join("agent/checkpoints")
        );
        assert_eq!(layout.conpty_cache_dir(), root.join("cache/conpty"));
        assert_eq!(layout.editors_cache_dir(), root.join("cache/editors"));
        assert_eq!(layout.open_cache_dir(), root.join("cache/open"));
        assert_eq!(layout.sandboxes_dir(), root.join("sandboxes"));
        assert_eq!(
            layout.legacy_windows_sandboxes_dir(),
            root.join("windows-agent-workspaces")
        );
        assert_eq!(layout.tmp_agent_dir(), root.join("tmp/agent"));
        assert_eq!(layout.tmp_terminal_dir(), root.join("tmp/terminal"));
        assert_eq!(layout.skills_dir(), root.join("skills"));
        assert_eq!(layout.logs_dir(), root.join("logs"));
        assert_eq!(layout.models_config_path(), root.join("models.json"));
        assert_eq!(
            layout.models_schema_path(),
            root.join("cache/models.schema.json")
        );
    }

    #[test]
    fn prune_stale_hashed_cache_entries_removes_old_versions_and_keeps_active_and_recent_staging() {
        let temp = tempfile::tempdir().unwrap();
        let active = temp.path().join("current-hash");
        let stale = temp.path().join("old-hash");
        let staging = temp.path().join(".conpty-recent");

        fs::create_dir_all(&active).unwrap();
        fs::write(active.join("conpty.dll"), b"new").unwrap();
        fs::create_dir_all(&stale).unwrap();
        fs::write(stale.join("conpty.dll"), b"old").unwrap();
        fs::create_dir_all(&staging).unwrap();
        fs::write(staging.join("conpty.dll"), b"staging").unwrap();

        prune_stale_hashed_cache_entries(temp.path(), "current-hash", ".conpty-");

        assert!(active.is_dir());
        assert!(!stale.exists());
        assert!(staging.is_dir());
    }
}
