//! Idempotent, fail-closed startup migration from the flat pre-3.8 `.shellspan`
//! layout to the layered `StorageLayout` (`data/`, `agent-runtime/`, `state/`,
//! `cache/`, `sandboxes/`, `tmp/`, `skills/`, `logs/`).
use crate::storage_layout::StorageLayout;
use log::{error, warn};
use rusqlite::{Connection, OpenFlags};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

const LEGACY_MAIN_DB: &str = "shellspan-main.db";
const LEGACY_FRONTEND_DB: &str = "frontend-state.db";
const LEGACY_KNOWN_HOSTS: &str = "known_hosts";
const LEGACY_TERMINAL_SUBMISSIONS_DIR: &str = "terminal-submissions";
const LEGACY_TERMINAL_SUBMISSIONS_INIT: &str = "terminal-submissions.initialized";
const LEGACY_PETDEX_JSON: &str = "petdex-messages.json";
const LEGACY_PETDEX_LOCK: &str = "petdex-messages.lock";
const LEGACY_CHECKPOINTS_DIR: &str = "agent-native-call-checkpoints";
const LEGACY_OBSOLETE_DB_FILES: &[&str] = &["shellspan.db", "shellspan.db-wal", "shellspan.db-shm"];
const LEGACY_OBSOLETE_SESSIONS_DIR: &str = "sessions";

pub(crate) fn migrate_if_needed(root: &Path) -> io::Result<()> {
    migrate_if_needed_with_recycler(root, recycle_to_os_trash)
}

fn migrate_if_needed_with_recycler(
    root: &Path,
    mut recycle: impl FnMut(&Path) -> io::Result<()>,
) -> io::Result<()> {
    match fs::symlink_metadata(root) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "ShellSpan data root must be a regular directory",
            ));
        }
        Ok(_) => {}
    }

    let layout = StorageLayout::new(root);

    // 1. Core SQLite databases (+ WAL/SHM) and known_hosts -> data/
    migrate_sqlite_database(&root.join(LEGACY_MAIN_DB), &layout.main_db_path())?;
    migrate_sqlite_database(
        &root.join(LEGACY_FRONTEND_DB),
        &layout.frontend_state_db_path(),
    )?;
    migrate_regular_file(&root.join(LEGACY_KNOWN_HOSTS), &layout.known_hosts_path())?;

    // 2. Terminal submission journal -> state/terminal/ (strictly fail-closed)
    migrate_terminal_submissions(root, &layout)?;

    // 3. Petdex integration files -> state/petdex/
    migrate_petdex_state(root, &layout)?;

    // 4. Agent native call checkpoints -> agent-runtime/checkpoints/
    migrate_directory(
        &root.join(LEGACY_CHECKPOINTS_DIR),
        &layout.agent_checkpoints_dir(),
    )?;

    // 5. Agent scratch local temporary workspaces tmp/<hex16> -> tmp/agent/<hex16>
    migrate_agent_scratch_temp_dirs(&layout)?;

    // 6. Re-creatable caches -> cache/ (best-effort on locked Windows handles)
    for (legacy_name, target) in [
        ("conpty", layout.conpty_cache_dir()),
        ("editors", layout.editors_cache_dir()),
        ("open-cache", layout.open_cache_dir()),
    ] {
        migrate_or_cleanup_cache_dir(&root.join(legacy_name), &target);
    }

    // 7. Remove legacy Windows sandbox parent only once naturally empty.
    remove_dir_if_empty(&layout.legacy_windows_sandboxes_dir());

    // 8. Recycle obsolete pre-3.x remnants once the current main DB is confirmed present.
    if layout.main_db_path().is_file() {
        recycle_obsolete_remnants(root, &mut recycle);
    }

    Ok(())
}

fn ensure_private_directory(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn validate_optional_regular_file(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("refusing to migrate non-regular file: {}", path.display()),
        )),
        Ok(_) => Ok(true),
    }
}

fn sqlite_sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut name: OsString = db_path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

fn checkpoint_sqlite_best_effort(db_path: &Path) {
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
    if let Ok(connection) = Connection::open_with_flags(db_path, flags) {
        let _ = connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
}

fn migrate_sqlite_database(src_db: &Path, dst_db: &Path) -> io::Result<()> {
    let src_meta = match fs::symlink_metadata(src_db) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
        Ok(meta) => meta,
    };
    if src_meta.file_type().is_symlink() || !src_meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "refusing to migrate non-regular database file: {}",
                src_db.display()
            ),
        ));
    }
    if fs::symlink_metadata(dst_db).is_ok() {
        warn!(
            "Skipping migration of {} because destination {} already exists",
            src_db.display(),
            dst_db.display()
        );
        return Ok(());
    }

    let src_wal = sqlite_sidecar_path(src_db, "-wal");
    let src_shm = sqlite_sidecar_path(src_db, "-shm");
    let dst_wal = sqlite_sidecar_path(dst_db, "-wal");
    let dst_shm = sqlite_sidecar_path(dst_db, "-shm");

    let has_wal = validate_optional_regular_file(&src_wal)?;
    let _ = validate_optional_regular_file(&src_shm)?;

    if has_wal {
        checkpoint_sqlite_best_effort(src_db);
    }

    if let Some(parent) = dst_db.parent() {
        ensure_private_directory(parent)?;
    }

    fs::rename(src_db, dst_db)?;
    if validate_optional_regular_file(&src_wal)? {
        if let Err(error) = fs::rename(&src_wal, &dst_wal) {
            let _ = fs::rename(dst_db, src_db);
            return Err(error);
        }
    }
    if validate_optional_regular_file(&src_shm)? {
        if let Err(error) = fs::rename(&src_shm, &dst_shm) {
            let _ = fs::remove_file(&src_shm);
            warn!(
                "Removed volatile SQLite shm {} after rename error: {error}",
                src_shm.display()
            );
        }
    }
    Ok(())
}

fn migrate_regular_file(src: &Path, dst: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(src) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
        Ok(meta) => meta,
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("refusing to migrate non-regular file: {}", src.display()),
        ));
    }
    if fs::symlink_metadata(dst).is_ok() {
        return Ok(());
    }
    if let Some(parent) = dst.parent() {
        ensure_private_directory(parent)?;
    }
    fs::rename(src, dst)
}

fn migrate_directory(src: &Path, dst: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(src) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
        Ok(meta) => meta,
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "refusing to migrate non-regular directory: {}",
                src.display()
            ),
        ));
    }
    if fs::symlink_metadata(dst).is_ok() {
        return Ok(());
    }
    if let Some(parent) = dst.parent() {
        ensure_private_directory(parent)?;
    }
    fs::rename(src, dst)
}

fn migrate_terminal_submissions(root: &Path, layout: &StorageLayout) -> io::Result<()> {
    // Never touch competing legacy journal namespaces; leave them untouched so
    // SubmissionJournal::initialize fails closed lazily without blocking app startup.
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.file_name().to_str().is_some_and(|name| {
            name.starts_with(LEGACY_TERMINAL_SUBMISSIONS_DIR)
                && name != LEGACY_TERMINAL_SUBMISSIONS_DIR
                && name != LEGACY_TERMINAL_SUBMISSIONS_INIT
        }) {
            error!(
                "Skipping terminal submission journal migration due to competing namespace {:?}; journal will remain fail-closed",
                entry.file_name()
            );
            return Ok(());
        }
    }

    let legacy_dir = root.join(LEGACY_TERMINAL_SUBMISSIONS_DIR);
    let legacy_init = root.join(LEGACY_TERMINAL_SUBMISSIONS_INIT);
    let target_dir = layout.terminal_submissions_dir();
    let target_init = layout.terminal_submissions_initialized_path();

    let has_legacy_dir = fs::symlink_metadata(&legacy_dir).is_ok();
    let has_legacy_init = fs::symlink_metadata(&legacy_init).is_ok();
    if !has_legacy_dir && !has_legacy_init {
        return Ok(());
    }

    let has_target_dir = fs::symlink_metadata(&target_dir).is_ok();
    let has_target_init = fs::symlink_metadata(&target_init).is_ok();
    if has_target_dir || has_target_init {
        error!(
            "Skipping terminal submission journal migration because both legacy and target namespaces exist; journal will remain fail-closed"
        );
        return Ok(());
    }

    if has_legacy_init {
        let meta = fs::symlink_metadata(&legacy_init)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            error!(
                "Skipping terminal submission journal migration because {} is not a regular file",
                legacy_init.display()
            );
            return Ok(());
        }
    }
    if has_legacy_dir {
        let meta = fs::symlink_metadata(&legacy_dir)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            error!(
                "Skipping terminal submission journal migration because {} is not a regular directory",
                legacy_dir.display()
            );
            return Ok(());
        }
    }

    let state_terminal = layout.terminal_state_dir();
    ensure_private_directory(&state_terminal)?;

    // Move the sentinel marker BEFORE the ledger directory so any crash mid-migration
    // leaves the sentinel without the directory (fail-closed, never allowing replay).
    if has_legacy_init {
        fs::rename(&legacy_init, &target_init)?;
    }
    if has_legacy_dir {
        fs::rename(&legacy_dir, &target_dir)?;
    }

    #[cfg(unix)]
    {
        let _ = fs::File::open(&state_terminal).and_then(|dir| dir.sync_all());
    }

    Ok(())
}

fn migrate_petdex_state(root: &Path, layout: &StorageLayout) -> io::Result<()> {
    let legacy_json = root.join(LEGACY_PETDEX_JSON);
    let legacy_lock = root.join(LEGACY_PETDEX_LOCK);
    let target_json = layout.petdex_messages_path();

    migrate_regular_file(&legacy_json, &target_json)?;

    if fs::symlink_metadata(&legacy_lock).is_ok() {
        let legacy_json_gone = fs::symlink_metadata(&legacy_json).is_err();
        if legacy_json_gone || fs::symlink_metadata(&target_json).is_ok() {
            if let Err(error) = fs::remove_file(&legacy_lock) {
                warn!(
                    "Could not remove legacy petdex lock {}: {error}",
                    legacy_lock.display()
                );
            }
        }
    }
    Ok(())
}

fn migrate_agent_scratch_temp_dirs(layout: &StorageLayout) -> io::Result<()> {
    let records_dir = layout.agent_scratch_dir().join("records");
    let Ok(entries) = fs::read_dir(&records_dir) else {
        return Ok(());
    };
    let old_tmp = layout.tmp_dir();
    let new_tmp = layout.tmp_agent_dir();

    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let Some(key) = name.strip_suffix(".json") else {
            continue;
        };
        if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let short = &key[..16];
        let src = old_tmp.join(short);
        let dst = new_tmp.join(short);
        let Ok(meta) = fs::symlink_metadata(&src) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        if fs::symlink_metadata(&dst).is_ok() {
            continue;
        }
        ensure_private_directory(&new_tmp)?;
        if let Err(error) = fs::rename(&src, &dst) {
            warn!(
                "Could not migrate agent scratch workspace {} -> {}: {error}",
                src.display(),
                dst.display()
            );
        }
    }
    Ok(())
}

fn migrate_or_cleanup_cache_dir(src: &Path, dst: &Path) {
    let Ok(meta) = fs::symlink_metadata(src) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return;
    }
    if fs::symlink_metadata(dst).is_err() {
        if let Some(parent) = dst.parent() {
            if let Err(error) = fs::create_dir_all(parent) {
                warn!(
                    "Could not create cache parent {}: {error}",
                    parent.display()
                );
                return;
            }
        }
        if fs::rename(src, dst).is_ok() {
            return;
        }
    }
    if let Err(error) = fs::remove_dir_all(src) {
        warn!(
            "Could not clean legacy cache directory {} (will retry next launch): {error}",
            src.display()
        );
    }
}

fn remove_dir_if_empty(dir: &Path) {
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return;
    }
    let Ok(mut entries) = fs::read_dir(dir) else {
        return;
    };
    if entries.next().is_none() {
        let _ = fs::remove_dir(dir);
    }
}

fn recycle_obsolete_remnants(root: &Path, recycle: &mut impl FnMut(&Path) -> io::Result<()>) {
    for file_name in LEGACY_OBSOLETE_DB_FILES {
        let path = root.join(file_name);
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if !meta.file_type().is_symlink() && meta.is_file() {
                if let Err(error) = recycle(&path) {
                    warn!(
                        "Could not recycle obsolete legacy file {}: {error}",
                        path.display()
                    );
                }
            }
        }
    }

    let legacy_sessions = root.join(LEGACY_OBSOLETE_SESSIONS_DIR);
    if let Ok(meta) = fs::symlink_metadata(&legacy_sessions) {
        if !meta.file_type().is_symlink() && meta.is_dir() {
            if let Err(error) = recycle(&legacy_sessions) {
                warn!(
                    "Could not recycle obsolete legacy sessions directory {}: {error}",
                    legacy_sessions.display()
                );
            }
        }
    }
}

fn recycle_to_os_trash(path: &Path) -> io::Result<()> {
    let context = trash::TrashContext::new();
    #[cfg(target_os = "macos")]
    let context = {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        let mut context = context;
        context.set_delete_method(DeleteMethod::NsFileManager);
        context
    };
    context
        .delete(path)
        .map_err(|error| io::Error::other(error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn mock_recycler(recycled: &mut Vec<PathBuf>) -> impl FnMut(&Path) -> io::Result<()> + '_ {
        move |path: &Path| {
            recycled.push(path.to_path_buf());
            let meta = fs::symlink_metadata(path)?;
            if meta.is_dir() {
                fs::remove_dir_all(path)
            } else {
                fs::remove_file(path)
            }
        }
    }

    #[test]
    fn migrates_full_legacy_root_snapshot_idempotently_and_leaves_zero_root_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        // Create WAL-mode main DB & frontend-state DB with active WAL frames
        {
            let conn = Connection::open(root.join("shellspan-main.db")).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode=WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('keep-main');",
            )
            .unwrap();
        }
        {
            let conn = Connection::open(root.join("frontend-state.db")).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode=WAL; CREATE TABLE p (k TEXT, v TEXT); INSERT INTO p VALUES ('k', 'keep-ui');",
            )
            .unwrap();
        }
        fs::write(root.join("known_hosts"), b"example.com ssh-ed25519 AAAA\n").unwrap();
        fs::write(
            root.join("petdex-messages.json"),
            br#"{"installation":"00000000-0000-4000-8000-000000000000","slots":[]}"#,
        )
        .unwrap();
        fs::write(root.join("petdex-messages.lock"), b"").unwrap();
        fs::write(
            root.join("terminal-submissions.initialized"),
            b"shellspan.terminal-submissions.sqlite/2\n",
        )
        .unwrap();
        fs::create_dir_all(root.join("terminal-submissions")).unwrap();
        fs::write(
            root.join("terminal-submissions/intentions.sqlite"),
            b"sqlite-payload",
        )
        .unwrap();

        // Checkpoints & agent-runtime & scratch tmp
        fs::create_dir_all(root.join("agent-native-call-checkpoints")).unwrap();
        fs::write(
            root.join("agent-native-call-checkpoints/cp-1.json"),
            b"{\"id\":\"cp-1\"}",
        )
        .unwrap();
        let scratch_key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        fs::create_dir_all(root.join("agent-runtime/scratch/records")).unwrap();
        fs::write(
            root.join("agent-runtime/scratch/records")
                .join(format!("{scratch_key}.json")),
            b"{}",
        )
        .unwrap();
        fs::create_dir_all(root.join("tmp").join(&scratch_key[..16])).unwrap();
        fs::write(
            root.join("tmp").join(&scratch_key[..16]).join("note.txt"),
            b"scratch-data",
        )
        .unwrap();

        // Caches, skills, logs, empty legacy windows sandbox dir
        fs::create_dir_all(root.join("conpty/abc")).unwrap();
        fs::write(root.join("conpty/abc/conpty.dll"), b"dll").unwrap();
        fs::create_dir_all(root.join("editors/def")).unwrap();
        fs::write(root.join("editors/def/mod.ps1"), b"ps1").unwrap();
        fs::create_dir_all(root.join("open-cache/u1")).unwrap();
        fs::create_dir_all(root.join("skills/my-skill")).unwrap();
        fs::create_dir_all(root.join("logs")).unwrap();
        fs::create_dir_all(root.join("windows-agent-workspaces")).unwrap();

        // Obsolete pre-3.x remnants
        fs::write(root.join("shellspan.db"), b"old-db").unwrap();
        fs::write(root.join("shellspan.db-wal"), b"old-wal").unwrap();
        fs::write(root.join("shellspan.db-shm"), b"old-shm").unwrap();
        fs::create_dir_all(root.join("sessions")).unwrap();
        fs::write(root.join("sessions/legacy.json"), b"{}").unwrap();

        let mut recycled = Vec::new();
        migrate_if_needed_with_recycler(root, mock_recycler(&mut recycled)).unwrap();

        let layout = StorageLayout::new(root);

        // Verify databases moved & readable
        let main_conn = Connection::open(layout.main_db_path()).unwrap();
        let val: String = main_conn
            .query_row("SELECT v FROM t", [], |r| r.get(0))
            .unwrap();
        assert_eq!(val, "keep-main");
        let ui_conn = Connection::open(layout.frontend_state_db_path()).unwrap();
        let ui_val: String = ui_conn
            .query_row("SELECT v FROM p WHERE k='k'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ui_val, "keep-ui");

        // Verify all target paths exist
        assert!(layout.known_hosts_path().is_file());
        assert!(layout.petdex_messages_path().is_file());
        assert!(layout.terminal_submissions_initialized_path().is_file());
        assert!(layout
            .terminal_submissions_dir()
            .join("intentions.sqlite")
            .is_file());
        assert!(layout.agent_checkpoints_dir().join("cp-1.json").is_file());
        assert!(layout
            .tmp_agent_dir()
            .join(&scratch_key[..16])
            .join("note.txt")
            .is_file());
        assert!(layout.conpty_cache_dir().join("abc/conpty.dll").is_file());
        assert!(layout.editors_cache_dir().join("def/mod.ps1").is_file());
        assert!(layout.open_cache_dir().join("u1").is_dir());

        // Verify obsolete remnants recycled
        let recycled_names: BTreeSet<String> = recycled
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            recycled_names,
            [
                "sessions",
                "shellspan.db",
                "shellspan.db-shm",
                "shellspan.db-wal"
            ]
            .into_iter()
            .map(String::from)
            .collect()
        );

        // Verify root directory contains ZERO loose files and only layered top-level folders
        let top_level: BTreeSet<String> = fs::read_dir(root)
            .unwrap()
            .map(|e| {
                let entry = e.unwrap();
                assert!(
                    entry.file_type().unwrap().is_dir(),
                    "unexpected non-directory at root: {:?}",
                    entry.file_name()
                );
                entry.file_name().to_string_lossy().into_owned()
            })
            .collect();
        assert_eq!(
            top_level,
            [
                "agent-runtime",
                "cache",
                "data",
                "logs",
                "skills",
                "state",
                "tmp"
            ]
            .into_iter()
            .map(String::from)
            .collect()
        );

        // Second run is strictly idempotent
        let mut second_recycled = Vec::new();
        migrate_if_needed_with_recycler(root, mock_recycler(&mut second_recycled)).unwrap();
        assert!(second_recycled.is_empty());
    }

    #[test]
    fn preserves_fail_closed_sentinel_when_legacy_submissions_directory_is_missing() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::write(
            root.join("terminal-submissions.initialized"),
            b"shellspan.terminal-submissions.sqlite/2\n",
        )
        .unwrap();

        let mut recycled = Vec::new();
        migrate_if_needed_with_recycler(root, mock_recycler(&mut recycled)).unwrap();

        let layout = StorageLayout::new(root);
        assert!(layout.terminal_submissions_initialized_path().is_file());
        assert!(!layout.terminal_submissions_dir().exists());
        assert!(!root.join("terminal-submissions.initialized").exists());
    }

    #[test]
    fn leaves_competing_or_duplicate_terminal_submission_namespaces_untouched_and_fail_closed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let competing = root.join("terminal-submissions-obsolete");
        fs::create_dir_all(&competing).unwrap();

        let mut recycled = Vec::new();
        migrate_if_needed_with_recycler(root, mock_recycler(&mut recycled)).unwrap();
        assert!(competing.is_dir());

        let journal = crate::terminal_command::journal::SubmissionJournal::unconfigured();
        journal.configure(root).unwrap();
        assert_eq!(
            journal
                .ensure_new_operation("agent", "task", "op")
                .unwrap_err(),
            "TERMINAL_SUBMISSION_JOURNAL_MIGRATION_REQUIRED"
        );

        let temp2 = tempfile::tempdir().unwrap();
        let root2 = temp2.path();
        let layout2 = StorageLayout::new(root2);
        fs::create_dir_all(root2.join("terminal-submissions")).unwrap();
        fs::create_dir_all(layout2.terminal_submissions_dir()).unwrap();
        migrate_if_needed_with_recycler(root2, mock_recycler(&mut recycled)).unwrap();
        assert!(root2.join("terminal-submissions").is_dir());
        assert!(layout2.terminal_submissions_dir().is_dir());

        let journal2 = crate::terminal_command::journal::SubmissionJournal::unconfigured();
        journal2.configure(root2).unwrap();
        assert_eq!(
            journal2
                .ensure_new_operation("agent", "task", "op")
                .unwrap_err(),
            "TERMINAL_SUBMISSION_JOURNAL_MIGRATION_REQUIRED"
        );
    }

    #[test]
    fn rejects_non_regular_sqlite_sidecar_without_moving_database() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::write(root.join("shellspan-main.db"), b"db-bytes").unwrap();
        fs::create_dir(root.join("shellspan-main.db-wal")).unwrap();

        let mut recycled = Vec::new();
        let err = migrate_if_needed_with_recycler(root, mock_recycler(&mut recycled)).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(root.join("shellspan-main.db").is_file());
        assert!(!StorageLayout::new(root).main_db_path().exists());
    }

    #[cfg(unix)]
    #[test]
    fn migrated_private_directories_keep_owner_only_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let scratch_key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        fs::create_dir_all(root.join("agent-runtime/scratch/records")).unwrap();
        fs::write(
            root.join("agent-runtime/scratch/records")
                .join(format!("{scratch_key}.json")),
            b"{}",
        )
        .unwrap();
        fs::create_dir_all(root.join("tmp").join(&scratch_key[..16])).unwrap();
        fs::write(root.join("known_hosts"), b"host ssh-ed25519 AAAA\n").unwrap();

        let mut recycled = Vec::new();
        migrate_if_needed_with_recycler(root, mock_recycler(&mut recycled)).unwrap();

        let layout = StorageLayout::new(root);
        for dir in [layout.data_dir(), layout.tmp_agent_dir()] {
            assert_eq!(
                fs::metadata(&dir).unwrap().permissions().mode() & 0o077,
                0,
                "expected 0700 permissions on {}",
                dir.display()
            );
        }
    }

    #[test]
    fn keeps_non_empty_legacy_windows_sandboxes_untouched() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let active_ws = root.join("windows-agent-workspaces/0123456789abcdef0123456789abcdef");
        fs::create_dir_all(&active_ws).unwrap();
        fs::write(active_ws.join("work.txt"), b"active").unwrap();

        let mut recycled = Vec::new();
        migrate_if_needed_with_recycler(root, mock_recycler(&mut recycled)).unwrap();

        assert!(active_ws.join("work.txt").is_file());
    }
}
