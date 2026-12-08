use crate::models::{
    CopyLocalPathsRequest, CreateRemoteEntryKind, ReadRemoteFileResponse, UploadConflictPolicy,
};
use crate::path_utils::portable_local_path;
use crate::remote_fs::{
    decode_file_preview_text, preview_extension_requires_complete_file,
    PREVIEW_COMPLETE_FILE_SIZE_LIMIT, PREVIEW_TEXT_PREFIX_SIZE_LIMIT,
};
use base64::Engine;
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_LOCAL_RECURSION_DEPTH: u32 = 512;

/// Normalizes an incoming IPC local filesystem path for host OS operations.
/// On Unix, backslashes are valid filename characters and must NOT be converted
/// into path separators (which would turn a literal filename like `..\victim`
/// into a directory traversal). On Windows, portable slash paths are accepted
/// natively after stripping verbatim prefixes.
pub(crate) fn normalize_local_os_path(path: &str) -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(portable_local_path(Path::new(path)))
    }
    #[cfg(not(windows))]
    {
        PathBuf::from(path)
    }
}

fn ensure_local_recursion_depth(depth: u32) -> Result<(), String> {
    if depth > MAX_LOCAL_RECURSION_DEPTH {
        return Err(format!(
            "local directory nesting exceeds the supported depth of {MAX_LOCAL_RECURSION_DEPTH} levels"
        ));
    }
    Ok(())
}

pub(crate) fn read_local_file_blocking(path: String) -> Result<ReadRemoteFileResponse, String> {
    let target = Path::new(&path);
    let metadata =
        fs::metadata(target).map_err(|error| format!("failed to inspect local file: {error}"))?;
    if metadata.is_dir() {
        return Err("cannot preview a directory".to_string());
    }
    if !metadata.is_file() {
        return Err("cannot preview a special local file".to_string());
    }

    let file_name = target
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "local-file".to_string());
    let size = metadata.len();
    let requires_complete_file = preview_extension_requires_complete_file(&file_name);
    let read_limit = if requires_complete_file {
        PREVIEW_COMPLETE_FILE_SIZE_LIMIT
    } else {
        PREVIEW_TEXT_PREFIX_SIZE_LIMIT
    };
    let response_path = portable_local_path(target);

    if requires_complete_file && size > read_limit {
        return Ok(ReadRemoteFileResponse {
            path: response_path,
            name: file_name,
            content: String::new(),
            size,
            is_text: false,
            content_encoding: "none".to_string(),
            truncated: true,
        });
    }

    let file =
        fs::File::open(target).map_err(|error| format!("failed to open local file: {error}"))?;
    let mut buffer = Vec::with_capacity((size.min(read_limit) + 1) as usize);
    file.take(read_limit + 1)
        .read_to_end(&mut buffer)
        .map_err(|error| format!("failed to read local file: {error}"))?;

    let mut truncated = size > read_limit;
    if buffer.len() as u64 > read_limit && requires_complete_file {
        return Ok(ReadRemoteFileResponse {
            path: response_path,
            name: file_name,
            content: String::new(),
            size,
            is_text: false,
            content_encoding: "none".to_string(),
            truncated: true,
        });
    }
    if buffer.len() as u64 > read_limit {
        buffer.truncate(read_limit as usize);
        truncated = true;
    }

    let decoded_text = decode_file_preview_text(&file_name, &buffer, truncated);
    let (content, is_text, content_encoding) = match decoded_text {
        Some(text) => (text, true, "utf8".to_string()),
        None => (
            base64::engine::general_purpose::STANDARD.encode(&buffer),
            false,
            "base64".to_string(),
        ),
    };

    Ok(ReadRemoteFileResponse {
        path: response_path,
        name: file_name,
        content,
        size,
        is_text,
        content_encoding,
        truncated,
    })
}

pub(crate) fn copy_local_paths_blocking(request: CopyLocalPathsRequest) -> Result<(), String> {
    if request.source_paths.is_empty() {
        return Err("no source paths were provided for copy".to_string());
    }

    let destination_directory = normalize_local_os_path(&request.destination_directory);
    let source_paths: Vec<PathBuf> = request
        .source_paths
        .iter()
        .map(|p| normalize_local_os_path(p))
        .collect();

    let destination_directory = destination_directory.as_path();
    fs::create_dir_all(destination_directory)
        .map_err(|error| format!("failed to create destination directory: {error}"))?;

    let mut existing_names = local_entry_names(destination_directory)?;

    if !request.conflict_policies.is_empty()
        && request.conflict_policies.len() != request.source_paths.len()
    {
        return Err("copy conflict policy count does not match source paths".to_string());
    }

    for (index, source_path) in source_paths.iter().enumerate() {
        let source_path = source_path.as_path();
        let file_name = source_path
            .file_name()
            .ok_or_else(|| format!("invalid source path: {}", source_path.display()))?
            .to_string_lossy()
            .to_string();
        let conflict_policy = request
            .conflict_policies
            .get(index)
            .copied()
            .unwrap_or(UploadConflictPolicy::Fail);
        let destination_name =
            match resolve_copy_target_name(&existing_names, &file_name, conflict_policy)? {
                Some(name) => name,
                None => continue,
            };
        let destination_path = destination_directory.join(&destination_name);
        // A system drag can hand us a path that already lives in the target
        // directory. Treat copying an entry onto itself as a no-op. Besides
        // avoiding fs::copy failures, this must happen before Replace removes
        // an existing directory, which would otherwise delete the source.
        if paths_refer_to_same_entry(source_path, &destination_path) {
            continue;
        }
        validate_copy_destination(source_path, &destination_path)?;
        if conflict_policy == UploadConflictPolicy::Replace {
            replace_local_entry(source_path, &destination_path)?;
        } else {
            copy_local_entry_to_path(source_path, &destination_path)?;
        }
        existing_names.insert(destination_name);
    }

    Ok(())
}

pub(crate) fn create_local_entry_blocking(
    directory: String,
    name: String,
    kind: CreateRemoteEntryKind,
) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("name must not be empty".to_string());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("'.' and '..' are not valid file names".to_string());
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err("name must not contain path separators".to_string());
    }
    let dir = normalize_local_os_path(&directory);
    if !dir.is_dir() {
        return Err(format!("destination is not a directory: {}", dir.display()));
    }
    let target = dir.join(trimmed);
    if fs::symlink_metadata(&target).is_ok() {
        return Err(format!("an entry named {trimmed} already exists"));
    }
    match kind {
        CreateRemoteEntryKind::Directory => {
            fs::create_dir(&target).map_err(|error| {
                format!("failed to create directory {}: {error}", target.display())
            })?;
        }
        CreateRemoteEntryKind::File => {
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
                .map_err(|error| format!("failed to create file {}: {error}", target.display()))?;
        }
    }
    Ok(portable_local_path(&target))
}

pub(crate) fn rename_local_path_blocking(path: String, new_name: String) -> Result<(), String> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        return Err("new name must not be empty".to_string());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("'.' and '..' are not valid file names".to_string());
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err("new name must not contain path separators".to_string());
    }
    let source = normalize_local_os_path(&path);
    if fs::symlink_metadata(&source).is_err() {
        return Err(format!("path does not exist: {}", source.display()));
    }
    let parent = source
        .parent()
        .ok_or_else(|| format!("cannot rename a path without parent: {}", source.display()))?;
    let destination = parent.join(trimmed);
    if source == destination {
        return Ok(());
    }
    if fs::symlink_metadata(&destination).is_ok()
        && !paths_refer_to_same_entry(&source, &destination)
    {
        return Err(format!("an entry named {trimmed} already exists"));
    }
    fs::rename(&source, &destination).map_err(|error| {
        format!(
            "failed to rename {} to {trimmed}: {error}",
            source.display()
        )
    })
}

pub(crate) fn paste_local_paths_blocking(
    source_paths: Vec<String>,
    destination_directory: String,
    copy_suffix: String,
) -> Result<Vec<String>, String> {
    if source_paths.is_empty() {
        return Err("no source paths were provided for paste".to_string());
    }

    let destination_directory = normalize_local_os_path(&destination_directory);
    let destination_directory = destination_directory.as_path();
    if !destination_directory.is_dir() {
        return Err(format!(
            "destination is not a directory: {}",
            destination_directory.display()
        ));
    }

    let mut existing_names = local_entry_names(destination_directory)?;
    let mut written = Vec::new();

    for source in &source_paths {
        let source_path = normalize_local_os_path(source);
        let file_name = source_path
            .file_name()
            .ok_or_else(|| format!("invalid source path: {}", source_path.display()))?
            .to_string_lossy()
            .to_string();
        let destination_name = resolve_paste_target_name(&existing_names, &file_name, &copy_suffix);
        let destination_path = destination_directory.join(&destination_name);
        if paths_refer_to_same_entry(&source_path, &destination_path) {
            continue;
        }
        validate_copy_destination(&source_path, &destination_path)?;
        copy_local_entry_to_path(&source_path, &destination_path)?;
        existing_names.insert(destination_name);
        // IPC path values always use the portable slash form on every OS.
        // Returning PathBuf's native rendering here produced mixed separators
        // on Windows because the destination had already been normalized.
        written.push(portable_local_path(&destination_path));
    }

    Ok(written)
}

pub(crate) fn trash_local_paths_blocking(paths: Vec<String>) -> Result<(), String> {
    if paths.is_empty() {
        return Err("no paths were provided for trash".to_string());
    }
    for path in &paths {
        let target = normalize_local_os_path(path);
        trash::delete(&target)
            .map_err(|error| format!("failed to move {} to trash: {error}", target.display()))?;
    }
    Ok(())
}

fn existing_name_matches(existing_names: &HashSet<String>, candidate: &str) -> bool {
    if existing_names.contains(candidate) {
        return true;
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        existing_names
            .iter()
            .any(|name| name.eq_ignore_ascii_case(candidate))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        false
    }
}

fn resolve_paste_target_name(
    existing_names: &HashSet<String>,
    base_name: &str,
    copy_suffix: &str,
) -> String {
    if !existing_name_matches(existing_names, base_name) {
        return base_name.to_string();
    }
    let (stem, extension) = split_file_name(base_name);
    for index in 1u32.. {
        let suffix = if index == 1 {
            format!(" {copy_suffix}")
        } else {
            format!(" {copy_suffix} {index}")
        };
        let candidate = match extension {
            Some(ext) => format!("{stem}{suffix}.{ext}"),
            None => format!("{stem}{suffix}"),
        };
        if !existing_name_matches(existing_names, &candidate) {
            return candidate;
        }
    }
    unreachable!()
}

fn split_file_name(name: &str) -> (&str, Option<&str>) {
    match name.rfind('.') {
        Some(index) if index > 0 => (&name[..index], Some(&name[index + 1..])),
        _ => (name, None),
    }
}

fn paths_refer_to_same_entry(source: &Path, destination: &Path) -> bool {
    if source == destination {
        return true;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(source_meta), Ok(dest_meta)) = (
            fs::symlink_metadata(source),
            fs::symlink_metadata(destination),
        ) {
            if source_meta.dev() == dest_meta.dev()
                && source_meta.ino() == dest_meta.ino()
                && (source_meta.file_type().is_symlink() || source_meta.nlink() == 1)
            {
                return true;
            }
        }
    }

    match (fs::canonicalize(source), fs::canonicalize(destination)) {
        (Ok(source), Ok(destination)) => source == destination,
        _ => false,
    }
}

fn validate_copy_destination(source: &Path, destination: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(source)
        .map_err(|error| format!("failed to stat source {}: {error}", source.display()))?;
    if !metadata.is_dir() {
        return Ok(());
    }

    let canonical_source = fs::canonicalize(source).map_err(|error| {
        format!(
            "failed to canonicalize source {}: {error}",
            source.display()
        )
    })?;
    let canonical_destination_parent = destination
        .parent()
        .ok_or_else(|| format!("copy destination has no parent: {}", destination.display()))
        .and_then(|parent| {
            fs::canonicalize(parent).map_err(|error| {
                format!(
                    "failed to canonicalize destination parent {}: {error}",
                    parent.display()
                )
            })
        })?;
    let destination_name = destination.file_name().ok_or_else(|| {
        format!(
            "copy destination has no file name: {}",
            destination.display()
        )
    })?;
    let normalized_destination = canonical_destination_parent.join(destination_name);

    if normalized_destination.starts_with(&canonical_source) {
        return Err(format!(
            "cannot copy directory {} into itself",
            source.display()
        ));
    }

    Ok(())
}

fn local_entry_names(directory: &Path) -> Result<HashSet<String>, String> {
    let mut names = HashSet::new();
    for entry in
        fs::read_dir(directory).map_err(|error| format!("failed to read directory: {error}"))?
    {
        let entry = entry.map_err(|error| format!("failed to read directory entry: {error}"))?;
        let name = entry.file_name().to_string_lossy().to_string();
        names.insert(name);
    }
    Ok(names)
}

fn resolve_copy_target_name(
    existing_names: &HashSet<String>,
    base_name: &str,
    policy: UploadConflictPolicy,
) -> Result<Option<String>, String> {
    if !existing_name_matches(existing_names, base_name) {
        return Ok(Some(base_name.to_string()));
    }

    match policy {
        UploadConflictPolicy::Overwrite | UploadConflictPolicy::Replace => {
            Ok(Some(base_name.to_string()))
        }
        UploadConflictPolicy::Skip => Ok(None),
        UploadConflictPolicy::Fail => Err(format!("local path already exists: {base_name}")),
    }
}

fn private_local_temp_directory(parent: &Path, prefix: &str) -> Result<tempfile::TempDir, String> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder
        .tempdir_in(parent)
        .map_err(|error| format!("failed to prepare local staging directory: {error}"))
}

fn replace_local_entry(source: &Path, destination: &Path) -> Result<(), String> {
    let parent = destination
        .parent()
        .ok_or_else(|| format!("copy destination has no parent: {}", destination.display()))?;
    let staging = private_local_temp_directory(parent, ".shellspan-copy-")?;
    let payload = staging.path().join("payload");
    copy_local_entry_to_path(source, &payload)?;

    let target_exists = match fs::symlink_metadata(destination) {
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            return Err(format!(
                "failed to inspect destination {}: {error}",
                destination.display()
            ));
        }
    };
    if !target_exists {
        return fs::rename(&payload, destination).map_err(|error| {
            format!(
                "failed to publish copied entry {}: {error}",
                destination.display()
            )
        });
    }

    let backup_dir = private_local_temp_directory(parent, ".shellspan-copy-backup-")?;
    let backup = backup_dir
        .path()
        .join(destination.file_name().ok_or_else(|| {
            format!(
                "copy destination has no file name: {}",
                destination.display()
            )
        })?);
    fs::rename(destination, &backup).map_err(|error| {
        format!(
            "failed to preserve previous target {}: {error}",
            destination.display()
        )
    })?;
    if let Err(error) = fs::rename(&payload, destination) {
        if let Err(rollback) = fs::rename(&backup, destination) {
            let _ = backup_dir.keep();
            return Err(format!(
                "failed to replace {}: {error}; previous target preserved at {}: {rollback}",
                destination.display(),
                backup.display(),
            ));
        }
        return Err(format!(
            "failed to replace {}: {error}",
            destination.display()
        ));
    }
    if let Err(error) = trash::delete(&backup) {
        let _ = backup_dir.keep();
        log::warn!(
            "Local copy completed but failed to move backup {} to trash: {error}",
            backup.display()
        );
    }
    Ok(())
}

fn copy_local_entry_to_path(source: &Path, destination: &Path) -> Result<(), String> {
    copy_local_entry_to_path_inner(source, destination, 0)
}

fn copy_local_entry_to_path_inner(
    source: &Path,
    destination: &Path,
    depth: u32,
) -> Result<(), String> {
    ensure_local_recursion_depth(depth)?;
    let metadata = fs::symlink_metadata(source)
        .map_err(|error| format!("failed to stat source {}: {error}", source.display()))?;

    if let Ok(existing_dest) = fs::symlink_metadata(destination) {
        if existing_dest.file_type().is_symlink() {
            return Err(format!(
                "refusing to overwrite local symlink destination: {}",
                destination.display()
            ));
        }
    }

    if metadata.is_dir() {
        fs::create_dir_all(destination).map_err(|error| {
            format!(
                "failed to create directory {}: {error}",
                destination.display()
            )
        })?;
        for entry in fs::read_dir(source)
            .map_err(|error| format!("failed to read directory {}: {error}", source.display()))?
        {
            let entry =
                entry.map_err(|error| format!("failed to read directory entry: {error}"))?;
            let entry_destination = destination.join(entry.file_name());
            copy_local_entry_to_path_inner(&entry.path(), &entry_destination, depth + 1)?;
        }
        Ok(())
    } else if metadata.is_symlink() {
        let target = fs::read_link(source)
            .map_err(|error| format!("failed to read symlink {}: {error}", source.display()))?;
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target, destination).map_err(|error| {
                format!(
                    "failed to create symlink {}: {error}",
                    destination.display()
                )
            })?;
        }
        #[cfg(windows)]
        {
            let resolved_target = if target.is_relative() {
                source
                    .parent()
                    .map(|parent| parent.join(&target))
                    .unwrap_or_else(|| target.clone())
            } else {
                target.clone()
            };
            if resolved_target.is_dir() {
                std::os::windows::fs::symlink_dir(&target, destination).map_err(|error| {
                    format!(
                        "failed to create symlink {}: {error}",
                        destination.display()
                    )
                })?;
            } else {
                std::os::windows::fs::symlink_file(&target, destination).map_err(|error| {
                    format!(
                        "failed to create symlink {}: {error}",
                        destination.display()
                    )
                })?;
            }
        }
        Ok(())
    } else {
        fs::copy(source, destination).map_err(|error| {
            format!(
                "failed to copy {} to {}: {error}",
                source.display(),
                destination.display()
            )
        })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    include!("tests/local_fs.rs");
}
