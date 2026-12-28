use crate::models::{RemoteConnectionRequest, RemoteFileKind, SessionManager};
use crate::sftp_pool::SftpPool;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, State};

const CLIPBOARD_TEXT_LIMIT: u64 = 8 * 1024 * 1024;

#[tauri::command]
pub(crate) async fn inspect_local_path(path: String) -> Result<Option<RemoteFileKind>, String> {
    tauri::async_runtime::spawn_blocking(move || local_path_kind(Path::new(&path)))
        .await
        .map_err(|error| format!("failed to inspect local path: {error}"))
}

fn local_path_kind(path: &Path) -> Option<RemoteFileKind> {
    if !path.is_absolute() {
        return None;
    }
    let metadata = fs::metadata(path).ok()?;
    match (metadata.is_file(), metadata.is_dir()) {
        (true, _) => Some(RemoteFileKind::File),
        (_, true) => Some(RemoteFileKind::Directory),
        _ => None,
    }
}

fn matches_direct_profile_route(
    database: &crate::db::Database,
    session_id: &str,
    connection: &RemoteConnectionRequest,
) -> bool {
    let Some(profile_id) = session_id
        .strip_prefix("direct-")
        .filter(|id| !id.is_empty())
    else {
        return false;
    };
    let Ok(Some(profile)) = database.get_profile(profile_id) else {
        return false;
    };
    if profile.host != connection.host
        || profile.port != connection.port
        || profile.username != connection.username
    {
        return false;
    }
    let stored_jump = match profile.jump_host_config.as_deref() {
        Some(raw) => match serde_json::from_str::<crate::models::JumpHostConfig>(raw) {
            Ok(jump) => Some((jump.host, jump.port, jump.username)),
            Err(_) => return false,
        },
        None => None,
    };
    let requested_jump = connection
        .jump_host
        .as_ref()
        .map(|jump| (jump.host.as_str(), jump.port, jump.username.as_str()));
    stored_jump
        .as_ref()
        .map(|(host, port, username)| (host.as_str(), *port, username.as_str()))
        == requested_jump
}

#[tauri::command]
pub(crate) async fn inspect_remote_path(
    app: AppHandle,
    sessions: State<'_, SessionManager>,
    database: State<'_, crate::db::Database>,
    credentials: State<'_, crate::keychain::CredentialManager>,
    pool: State<'_, SftpPool>,
    session_id: String,
    mut connection: RemoteConnectionRequest,
    path: String,
) -> Result<Option<RemoteFileKind>, String> {
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.bytes().any(|byte| byte.is_ascii_control())
    {
        return Ok(None);
    }
    let sessions = sessions.inner().clone();
    let database = database.inner().clone();
    let credentials = credentials.inner().clone();
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let route_matches = |conn: &RemoteConnectionRequest| {
            if session_id.starts_with("direct-") {
                matches_direct_profile_route(&database, &session_id, conn)
            } else {
                sessions.matches_connected_ssh_route(&session_id, conn)
            }
        };
        if !route_matches(&connection) {
            return None;
        }
        let known_hosts = crate::known_hosts::known_hosts_path(&app).ok()?;
        crate::commands::resolve_keychain_key_for_remote(&credentials, &mut connection).ok()?;
        let kind = crate::remote_fs::inspect_path_kind(&connection, &path, &pool, &known_hosts)?;
        route_matches(&connection).then_some(kind)
    })
    .await
    .map_err(|error| format!("failed to inspect remote path: {error}"))
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LocalFileApp {
    VsCode,
    Terminal,
    Iterm,
    Xcode,
    AndroidStudio,
    SystemPicker,
}

#[cfg(target_os = "macos")]
impl LocalFileApp {
    const MAC_APPS: [Self; 5] = [
        Self::VsCode,
        Self::Terminal,
        Self::Iterm,
        Self::Xcode,
        Self::AndroidStudio,
    ];

    fn bundle_id(self) -> Option<&'static str> {
        match self {
            Self::VsCode => Some("com.microsoft.VSCode"),
            Self::Terminal => Some("com.apple.Terminal"),
            Self::Iterm => Some("com.googlecode.iterm2"),
            Self::Xcode => Some("com.apple.dt.Xcode"),
            Self::AndroidStudio => Some("com.google.android.studio"),
            Self::SystemPicker => None,
        }
    }

    fn bundle_path(self) -> Option<PathBuf> {
        use objc2_app_kit::NSWorkspace;
        use objc2_foundation::NSString;

        let id = self.bundle_id()?;
        objc2::rc::autoreleasepool(|_| {
            let bundle = NSWorkspace::sharedWorkspace()
                .URLForApplicationWithBundleIdentifier(&NSString::from_str(id))?;
            bundle.path().map(|path| path.to_string().into())
        })
    }
}

#[tauri::command]
pub(crate) async fn list_local_file_apps() -> Result<Vec<LocalFileApp>, String> {
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(|| {
        LocalFileApp::MAC_APPS
            .into_iter()
            .filter(|app| app.bundle_path().is_some())
            .collect()
    })
    .await
    .map_err(|error| format!("failed to list file applications: {error}"));

    #[cfg(target_os = "windows")]
    return Ok(vec![LocalFileApp::SystemPicker]);

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    Ok(Vec::new())
}

#[tauri::command]
pub(crate) async fn open_local_file_with(
    path: String,
    line: Option<u32>,
    column: Option<u32>,
    app: LocalFileApp,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || {
        let path = canonical_local_path(Path::new(&path))?;
        let id = app.bundle_id().ok_or("invalid application choice")?;
        if let (LocalFileApp::VsCode, Some(line)) = (app, line.filter(|line| *line > 0)) {
            if path.is_file() {
                return open_vs_code_at_line(path, line, column);
            }
        }
        let target =
            if matches!(app, LocalFileApp::Terminal | LocalFileApp::Iterm) && path.is_file() {
                path.parent().ok_or("file has no parent directory")?
            } else {
                &path
            };
        crate::file_actions::open_with_application(target, id).map(|_| ())
    })
    .await
    .map_err(|error| format!("failed to run launch task: {error}"))?;

    #[cfg(not(target_os = "macos"))]
    let _ = (line, column);

    #[cfg(target_os = "windows")]
    if matches!(app, LocalFileApp::SystemPicker) {
        return crate::file_actions::open_local_file_with_application(path, "system-picker".into())
            .await;
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = (path, app);
    #[cfg(not(target_os = "macos"))]
    Err("invalid application choice".into())
}

#[cfg(target_os = "macos")]
fn open_vs_code_at_line(path: PathBuf, line: u32, column: Option<u32>) -> Result<(), String> {
    use std::process::{Command, Stdio};

    let bundle = LocalFileApp::VsCode
        .bundle_path()
        .ok_or("VS Code is not installed")?;
    let mut location = path.into_os_string();
    location.push(format!(":{line}:{}", column.unwrap_or(1).max(1)));
    let status = Command::new(bundle.join("Contents/Resources/app/bin/code"))
        .arg("--goto")
        .arg(location)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|error| format!("failed to launch VS Code: {error}"))?;
    if !status.success() {
        return Err(format!("VS Code launcher exited with {status}"));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn save_local_file_as(path: String, title: String) -> Result<bool, String> {
    let source = path.clone();
    let name = tauri::async_runtime::spawn_blocking(move || {
        let source = Path::new(&source);
        if !canonical_local_path(source)?.is_file() {
            return Err("source must be a regular file".into());
        }
        source
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
            .ok_or_else(|| String::from("source file has no name"))
    })
    .await
    .map_err(|error| format!("failed to inspect source: {error}"))??;
    let destination =
        crate::file_actions::pick_preview_save_destination(name, Some(path.clone()), title).await?;
    let Some(destination) = destination else {
        return Ok(false);
    };
    crate::file_actions::save_local_preview_file(path, destination).await?;
    Ok(true)
}

#[tauri::command]
pub(crate) async fn read_local_file_text(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_file_text(&path, CLIPBOARD_TEXT_LIMIT))
        .await
        .map_err(|error| format!("failed to run file read task: {error}"))?
}

fn canonical_local_path(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("path must be absolute".into());
    }
    let path = path
        .canonicalize()
        .map_err(|error| format!("failed to resolve path: {error}"))?;
    let metadata =
        fs::metadata(&path).map_err(|error| format!("failed to inspect path: {error}"))?;
    if !metadata.is_file() && !metadata.is_dir() {
        return Err("path must be a regular file or directory".into());
    }
    Ok(path)
}

fn read_file_text(path: &str, limit: u64) -> Result<String, String> {
    let path = canonical_local_path(Path::new(path))?;
    if !path.is_file() {
        return Err("source must be a regular file".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Refuse a substituted symlink or FIFO at the final component.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options
        .open(&path)
        .map_err(|error| format!("failed to open source: {error}"))?;
    if !file
        .metadata()
        .map_err(|error| format!("failed to inspect source: {error}"))?
        .is_file()
    {
        return Err("source must be a regular file".into());
    }
    let mut contents = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut contents)
        .map_err(|error| format!("failed to read source: {error}"))?;
    if contents.len() as u64 > limit {
        return Err("file exceeds the clipboard size limit".into());
    }
    crate::remote_fs::decode_preview_text(&contents, false)
        .ok_or_else(|| "file does not contain supported text".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inspects_existing_absolute_files_and_directories() {
        let directory = tempfile::tempdir().unwrap();
        let file = tempfile::NamedTempFile::new_in(directory.path()).unwrap();
        assert_eq!(local_path_kind(file.path()), Some(RemoteFileKind::File));
        assert_eq!(
            local_path_kind(directory.path()),
            Some(RemoteFileKind::Directory)
        );
        assert_eq!(local_path_kind(&directory.path().join("missing")), None);
        assert_eq!(local_path_kind(Path::new(".")), None);
    }

    #[test]
    fn reads_complete_text_and_rejects_non_text_or_oversized_sources() {
        let temporary = tempfile::tempdir().unwrap();
        let path = temporary.path().join("file with spaces.svg");
        let path_string = path.to_str().unwrap();
        let text = "第一行\r\nsecond line\n";
        fs::write(&path, text).unwrap();
        assert_eq!(
            read_file_text(path_string, text.len() as u64).unwrap(),
            text
        );
        assert!(read_file_text(path_string, text.len() as u64 - 1).is_err());
        fs::write(&path, [0, 0xff, 0, 42]).unwrap();
        assert!(read_file_text(path_string, 1024).is_err());
        assert!(read_file_text(temporary.path().to_str().unwrap(), 1024).is_err());
        assert!(read_file_text("relative.txt", 1024).is_err());
    }

    #[test]
    fn save_as_reuses_the_native_copy_and_preserves_binary_bytes() {
        let temporary = tempfile::tempdir().unwrap();
        let source = temporary.path().join("original.bin");
        let target = temporary.path().join("renamed copy.bin");
        let bytes = [0x00, 0xff, 0x8a, 0x0a];
        fs::write(&source, bytes).unwrap();
        let destination = crate::file_actions::SaveFileDestination::selected(&target).unwrap();
        tauri::async_runtime::block_on(crate::file_actions::save_local_preview_file(
            source.to_str().unwrap().to_owned(),
            destination,
        ))
        .unwrap();
        assert_eq!(fs::read(&source).unwrap(), bytes);
        assert_eq!(fs::read(&target).unwrap(), bytes);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn native_application_discovery_finds_the_installed_terminal() {
        assert!(LocalFileApp::Terminal.bundle_path().unwrap().is_dir());
        let apps = tauri::async_runtime::block_on(list_local_file_apps()).unwrap();
        assert!(apps.iter().any(|app| matches!(app, LocalFileApp::Terminal)));
    }

    #[test]
    fn direct_profile_route_validation_matches_saved_profile_and_rejects_drift() {
        let dir = tempfile::tempdir().unwrap();
        let database = crate::db::Database::open(&dir.path().join("profiles.db")).unwrap();
        let jump = crate::models::JumpHostConfig {
            host: "bastion.example".into(),
            port: 2222,
            username: "jumpuser".into(),
            auth_method: crate::models::AuthMethod::Agent,
            password: None,
            keychain_key_id: None,
            private_key_data: None,
            passphrase: None,
        };
        let profile = crate::models::ProfileRow {
            id: "prof-175".into(),
            name: "for-you".into(),
            host: "175.178.66.45".into(),
            port: 22,
            username: "root".into(),
            auth_method: crate::models::ProfileAuthMethod::Password,
            keychain_key_id: None,
            jump_host_config: Some(serde_json::to_string(&jump).unwrap()),
            organization_json: None,
            created_at: 1,
            updated_at: 1,
            transport_mode: crate::models::SshTransportMode::Builtin,
            openssh_alias: None,
            remote_helper_mode: crate::models::RemoteHelperMode::Off,
        };
        database.insert_profile(&profile).unwrap();

        let connection = RemoteConnectionRequest {
            host: "175.178.66.45".into(),
            port: 22,
            username: "root".into(),
            auth_method: crate::models::AuthMethod::Password,
            password: None,
            keychain_key_id: None,
            private_key_data: None,
            passphrase: None,
            identity_files: None,
            jump_host: Some(jump.clone()),
            transport_mode: crate::models::SshTransportMode::Builtin,
            openssh_alias: None,
            remote_helper_mode: crate::models::RemoteHelperMode::Off,
        };

        assert!(matches_direct_profile_route(
            &database,
            "direct-prof-175",
            &connection
        ));
        assert!(!matches_direct_profile_route(
            &database,
            "ssh-live-1",
            &connection
        ));
        assert!(!matches_direct_profile_route(
            &database,
            "direct-missing",
            &connection
        ));
        assert!(!matches_direct_profile_route(
            &database,
            "direct-prof-175",
            &RemoteConnectionRequest {
                host: "10.0.0.99".into(),
                ..connection.clone()
            }
        ));
        assert!(!matches_direct_profile_route(
            &database,
            "direct-prof-175",
            &RemoteConnectionRequest {
                jump_host: None,
                ..connection
            }
        ));
    }
}
