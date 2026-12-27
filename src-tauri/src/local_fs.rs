use crate::models::{
    CopyLocalPathsRequest, CreateRemoteEntryKind, FileEditReadOnlyReason, LocalFileStatResponse,
    RawFilePreviewResponse, ReadEditableFileResponse, ReadRemoteFileResponse, TextLineEnding,
    UploadConflictPolicy, WriteFileResponse, WriteLocalFileRequest,
};
use crate::path_utils::portable_local_path;
use crate::remote_fs::{
    decode_file_preview_text, preview_extension_requires_complete_file,
    PREVIEW_COMPLETE_FILE_SIZE_LIMIT, PREVIEW_TEXT_PREFIX_SIZE_LIMIT,
};
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub(crate) const EDIT_LOCAL_FILE_SIZE_LIMIT: u64 = 10 * 1024 * 1024;
pub(crate) const EDIT_REMOTE_FILE_SIZE_LIMIT: u64 = 5 * 1024 * 1024;
pub(crate) const EDIT_FULL_FEATURE_SIZE_LIMIT: u64 = 2 * 1024 * 1024;
pub(crate) const EDIT_LONG_LINE_CHAR_THRESHOLD: usize = 10_000;
const UTF8_BOM: &[u8] = &[0xef, 0xbb, 0xbf];

pub(crate) fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub(crate) struct AnalyzedEditableText {
    pub(crate) content: String,
    pub(crate) line_ending: TextLineEnding,
    pub(crate) has_bom: bool,
    pub(crate) large_file_mode: bool,
    pub(crate) sha256: String,
}

pub(crate) fn analyze_editable_utf8_bytes(
    raw: &[u8],
) -> Result<AnalyzedEditableText, FileEditReadOnlyReason> {
    if raw.starts_with(&[0xff, 0xfe]) || raw.starts_with(&[0xfe, 0xff]) {
        return Err(FileEditReadOnlyReason::NonUtf8);
    }
    if raw.contains(&0) {
        return Err(FileEditReadOnlyReason::Binary);
    }

    let (has_bom, body) = if raw.starts_with(UTF8_BOM) {
        (true, &raw[UTF8_BOM.len()..])
    } else {
        (false, raw)
    };

    let text = std::str::from_utf8(body).map_err(|_| FileEditReadOnlyReason::NonUtf8)?;
    let suspicious_controls = text
        .chars()
        .filter(|character| character.is_control() && !matches!(character, '\n' | '\r' | '\t'))
        .count();
    if suspicious_controls > (text.chars().count() / 50).max(1) {
        return Err(FileEditReadOnlyReason::Binary);
    }

    let mut crlf_count = 0usize;
    let mut lf_only_count = 0usize;
    let bytes = text.as_bytes();
    for (index, &byte) in bytes.iter().enumerate() {
        if byte == b'\n' {
            if index > 0 && bytes[index - 1] == b'\r' {
                crlf_count += 1;
            } else {
                lf_only_count += 1;
            }
        }
    }
    let line_ending = if crlf_count > 0 && crlf_count >= lf_only_count {
        TextLineEnding::Crlf
    } else {
        TextLineEnding::Lf
    };

    let normalized = if crlf_count > 0 {
        text.replace("\r\n", "\n")
    } else {
        text.to_string()
    };

    let has_long_line = normalized.split('\n').any(|line| {
        line.len() > EDIT_LONG_LINE_CHAR_THRESHOLD
            && line.chars().count() > EDIT_LONG_LINE_CHAR_THRESHOLD
    });
    let large_file_mode = raw.len() as u64 > EDIT_FULL_FEATURE_SIZE_LIMIT || has_long_line;

    Ok(AnalyzedEditableText {
        content: normalized,
        line_ending,
        has_bom,
        large_file_mode,
        sha256: compute_sha256_hex(raw),
    })
}

pub(crate) fn encode_editable_text_bytes(
    content: &str,
    line_ending: TextLineEnding,
    has_bom: bool,
) -> Vec<u8> {
    let normalized = if content.contains("\r\n") {
        content.replace("\r\n", "\n")
    } else {
        content.to_string()
    };
    let encoded_body = match line_ending {
        TextLineEnding::Lf => normalized,
        TextLineEnding::Crlf => normalized.replace('\n', "\r\n"),
    };
    let mut bytes =
        Vec::with_capacity(encoded_body.len() + if has_bom { UTF8_BOM.len() } else { 0 });
    if has_bom {
        bytes.extend_from_slice(UTF8_BOM);
    }
    bytes.extend_from_slice(encoded_body.as_bytes());
    bytes
}

fn metadata_modified_ms(metadata: &fs::Metadata) -> Option<u64> {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
}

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

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn read_local_file_blocking(path: String) -> Result<ReadRemoteFileResponse, String> {
    read_local_file_raw_blocking(path).map(RawFilePreviewResponse::into_json_response)
}

pub(crate) fn read_local_file_raw_blocking(path: String) -> Result<RawFilePreviewResponse, String> {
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
        return Ok(RawFilePreviewResponse {
            path: response_path,
            name: file_name,
            size,
            is_text: false,
            content_encoding: "none".to_string(),
            truncated: true,
            payload: Vec::new(),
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
        return Ok(RawFilePreviewResponse {
            path: response_path,
            name: file_name,
            size,
            is_text: false,
            content_encoding: "none".to_string(),
            truncated: true,
            payload: Vec::new(),
        });
    }
    if buffer.len() as u64 > read_limit {
        buffer.truncate(read_limit as usize);
        truncated = true;
    }

    let decoded_text = decode_file_preview_text(&file_name, &buffer, truncated);
    let (payload, is_text, content_encoding) = match decoded_text {
        Some(text) => (text.into_bytes(), true, "utf8".to_string()),
        None => (buffer, false, "binary".to_string()),
    };

    Ok(RawFilePreviewResponse {
        path: response_path,
        name: file_name,
        size,
        is_text,
        content_encoding,
        truncated,
        payload,
    })
}

pub(crate) fn read_local_file_for_edit_blocking(
    path: String,
) -> Result<ReadEditableFileResponse, String> {
    let target = normalize_local_os_path(&path);
    let metadata =
        fs::metadata(&target).map_err(|error| format!("failed to inspect local file: {error}"))?;
    if metadata.is_dir() {
        return Err("cannot open a directory".to_string());
    }
    if !metadata.is_file() {
        return Err("cannot open a special local file".to_string());
    }

    let modified_ms = metadata_modified_ms(&metadata);
    let is_fs_readonly = metadata.permissions().readonly();
    let file_name = target
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "local-file".to_string());
    let size = metadata.len();
    let response_path = portable_local_path(&target);

    if preview_extension_requires_complete_file(&file_name) {
        let preview = read_local_file_blocking(path)?;
        return Ok(ReadEditableFileResponse {
            path: preview.path,
            name: preview.name,
            content: preview.content,
            size: preview.size,
            is_text: preview.is_text,
            content_encoding: preview.content_encoding,
            truncated: preview.truncated,
            editable: false,
            large_file_mode: false,
            read_only_reason: Some(if preview.truncated {
                FileEditReadOnlyReason::TooLarge
            } else {
                FileEditReadOnlyReason::Binary
            }),
            line_ending: TextLineEnding::Lf,
            has_bom: false,
            sha256: None,
            modified_ms,
        });
    }

    if size > EDIT_LOCAL_FILE_SIZE_LIMIT {
        let preview = read_local_file_blocking(path)?;
        return Ok(ReadEditableFileResponse {
            path: preview.path,
            name: preview.name,
            content: preview.content,
            size: preview.size,
            is_text: preview.is_text,
            content_encoding: preview.content_encoding,
            truncated: preview.truncated,
            editable: false,
            large_file_mode: true,
            read_only_reason: Some(FileEditReadOnlyReason::TooLarge),
            line_ending: TextLineEnding::Lf,
            has_bom: false,
            sha256: None,
            modified_ms,
        });
    }

    let file =
        fs::File::open(&target).map_err(|error| format!("failed to open local file: {error}"))?;
    let mut buffer = Vec::with_capacity((size.min(EDIT_LOCAL_FILE_SIZE_LIMIT) + 1) as usize);
    file.take(EDIT_LOCAL_FILE_SIZE_LIMIT + 1)
        .read_to_end(&mut buffer)
        .map_err(|error| format!("failed to read local file: {error}"))?;

    if buffer.len() as u64 > EDIT_LOCAL_FILE_SIZE_LIMIT {
        buffer.truncate(PREVIEW_TEXT_PREFIX_SIZE_LIMIT as usize);
        let decoded_text = decode_file_preview_text(&file_name, &buffer, true);
        let (content, is_text, content_encoding) = match decoded_text {
            Some(text) => (text, true, "utf8".to_string()),
            None => (
                base64::engine::general_purpose::STANDARD.encode(&buffer),
                false,
                "base64".to_string(),
            ),
        };
        return Ok(ReadEditableFileResponse {
            path: response_path,
            name: file_name,
            content,
            size: size.max(EDIT_LOCAL_FILE_SIZE_LIMIT + 1),
            is_text,
            content_encoding,
            truncated: true,
            editable: false,
            large_file_mode: true,
            read_only_reason: Some(FileEditReadOnlyReason::TooLarge),
            line_ending: TextLineEnding::Lf,
            has_bom: false,
            sha256: None,
            modified_ms,
        });
    }

    match analyze_editable_utf8_bytes(&buffer) {
        Ok(analyzed) => Ok(ReadEditableFileResponse {
            path: response_path,
            name: file_name,
            content: analyzed.content,
            size: buffer.len() as u64,
            is_text: true,
            content_encoding: "utf8".to_string(),
            truncated: false,
            editable: !is_fs_readonly,
            large_file_mode: analyzed.large_file_mode,
            read_only_reason: if is_fs_readonly {
                Some(FileEditReadOnlyReason::PermissionDenied)
            } else {
                None
            },
            line_ending: analyzed.line_ending,
            has_bom: analyzed.has_bom,
            sha256: Some(analyzed.sha256),
            modified_ms,
        }),
        Err(reason) => {
            let preview_slice = if buffer.len() as u64 > PREVIEW_TEXT_PREFIX_SIZE_LIMIT {
                &buffer[..PREVIEW_TEXT_PREFIX_SIZE_LIMIT as usize]
            } else {
                &buffer[..]
            };
            let truncated = buffer.len() as u64 > PREVIEW_TEXT_PREFIX_SIZE_LIMIT;
            let decoded_text = decode_file_preview_text(&file_name, preview_slice, truncated);
            let (content, is_text, content_encoding) = match decoded_text {
                Some(text) => (text, true, "utf8".to_string()),
                None => (
                    base64::engine::general_purpose::STANDARD.encode(preview_slice),
                    false,
                    "base64".to_string(),
                ),
            };
            Ok(ReadEditableFileResponse {
                path: response_path,
                name: file_name,
                content,
                size: buffer.len() as u64,
                is_text,
                content_encoding,
                truncated,
                editable: false,
                large_file_mode: false,
                read_only_reason: Some(reason),
                line_ending: TextLineEnding::Lf,
                has_bom: false,
                sha256: None,
                modified_ms,
            })
        }
    }
}

pub(crate) fn write_local_file_blocking(
    request: WriteLocalFileRequest,
) -> Result<WriteFileResponse, String> {
    if request.path.trim().is_empty() {
        return Err("local file path cannot be empty".to_string());
    }
    let requested_path = normalize_local_os_path(&request.path);
    let response_path = portable_local_path(&requested_path);

    let write_target = match fs::symlink_metadata(&requested_path) {
        Ok(symlink_meta) if symlink_meta.file_type().is_symlink() => {
            fs::canonicalize(&requested_path)
                .map_err(|error| format!("failed to resolve symlink target: {error}"))?
        }
        _ => requested_path.clone(),
    };

    let existing_meta = match fs::metadata(&write_target) {
        Ok(meta) => {
            if meta.is_dir() {
                return Err("cannot write to a directory".to_string());
            }
            if !meta.is_file() {
                return Err("cannot write to a special local file".to_string());
            }
            if meta.permissions().readonly() {
                return Err("file is read-only".to_string());
            }
            Some(meta)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!("failed to inspect local file: {error}")),
    };

    if request.content.len() as u64 > EDIT_LOCAL_FILE_SIZE_LIMIT {
        return Err(format!(
            "local file content exceeds editable size limit ({} bytes)",
            EDIT_LOCAL_FILE_SIZE_LIMIT
        ));
    }

    if !request.force {
        if let Some(expected_sha256) = request.expected_sha256.as_deref() {
            if let Some(meta) = existing_meta.as_ref() {
                let existing_len = meta.len();
                if existing_len > EDIT_LOCAL_FILE_SIZE_LIMIT {
                    return Ok(WriteFileResponse {
                        status: "conflict".to_string(),
                        path: response_path,
                        size: existing_len,
                        sha256: String::new(),
                        modified_ms: metadata_modified_ms(meta),
                    });
                }
                let mut file = fs::File::open(&write_target).map_err(|error| {
                    format!("failed to read local file for conflict check: {error}")
                })?;
                let mut hasher = Sha256::new();
                let mut buffer = [0_u8; 64 * 1024];
                let mut read_total = 0_u64;
                loop {
                    let count = file.read(&mut buffer).map_err(|error| {
                        format!("failed to read local file for conflict check: {error}")
                    })?;
                    if count == 0 {
                        break;
                    }
                    read_total = read_total.saturating_add(count as u64);
                    if read_total > EDIT_LOCAL_FILE_SIZE_LIMIT {
                        return Ok(WriteFileResponse {
                            status: "conflict".to_string(),
                            path: response_path,
                            size: read_total,
                            sha256: String::new(),
                            modified_ms: metadata_modified_ms(meta),
                        });
                    }
                    hasher.update(&buffer[..count]);
                }
                let current_sha256 = hex::encode(hasher.finalize());
                if current_sha256 != expected_sha256 {
                    return Ok(WriteFileResponse {
                        status: "conflict".to_string(),
                        path: response_path,
                        size: read_total,
                        sha256: current_sha256,
                        modified_ms: metadata_modified_ms(meta),
                    });
                }
            }
        }
    }

    let encoded =
        encode_editable_text_bytes(&request.content, request.line_ending, request.has_bom);
    if encoded.len() as u64 > EDIT_LOCAL_FILE_SIZE_LIMIT {
        return Err(format!(
            "local file content exceeds editable size limit ({} bytes)",
            EDIT_LOCAL_FILE_SIZE_LIMIT
        ));
    }
    let new_sha256 = compute_sha256_hex(&encoded);
    let parent_dir = write_target
        .parent()
        .ok_or_else(|| "cannot resolve parent directory for local file".to_string())?;

    let mut temp_file = tempfile::Builder::new()
        .prefix(".shellspan-edit-")
        .tempfile_in(parent_dir)
        .map_err(|error| format!("failed to create temporary file for save: {error}"))?;

    if let Some(meta) = existing_meta.as_ref() {
        let _ = temp_file.as_file().set_permissions(meta.permissions());
    }

    temp_file
        .write_all(&encoded)
        .and_then(|_| temp_file.as_file().sync_all())
        .map_err(|error| format!("failed to write temporary file: {error}"))?;

    temp_file
        .persist(&write_target)
        .map_err(|error| format!("failed to replace local file: {}", error.error))?;

    let updated_modified_ms = fs::metadata(&write_target)
        .ok()
        .and_then(|meta| metadata_modified_ms(&meta));

    Ok(WriteFileResponse {
        status: "saved".to_string(),
        path: response_path,
        size: encoded.len() as u64,
        sha256: new_sha256,
        modified_ms: updated_modified_ms,
    })
}

pub(crate) fn stat_local_file_blocking(
    path: String,
    include_hash: bool,
) -> Result<LocalFileStatResponse, String> {
    let target = normalize_local_os_path(&path);
    match fs::metadata(&target) {
        Ok(metadata) => {
            if !metadata.is_file() {
                return Ok(LocalFileStatResponse {
                    exists: false,
                    size: None,
                    modified_ms: None,
                    sha256: None,
                });
            }
            let size = metadata.len();
            let modified_ms = metadata_modified_ms(&metadata);
            let sha256 = if include_hash && size <= EDIT_LOCAL_FILE_SIZE_LIMIT {
                fs::read(&target)
                    .ok()
                    .map(|bytes| compute_sha256_hex(&bytes))
            } else {
                None
            };
            Ok(LocalFileStatResponse {
                exists: true,
                size: Some(size),
                modified_ms,
                sha256,
            })
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(LocalFileStatResponse {
            exists: false,
            size: None,
            modified_ms: None,
            sha256: None,
        }),
        Err(error) => Err(format!("failed to stat local file: {error}")),
    }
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
