use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use ssh2::RenameFlags;
use tempfile::NamedTempFile;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::agent_runtime::{
    decode_write_file_arguments_native, AgentToolCallNative, AgentToolTargetNative,
    ApplyPatchArgumentsNative, EditFileArgumentsNative, FileEncodingNative,
    ListDirectoryArgumentsNative, PatchPreconditionNative, ReadFileArgumentsNative,
    SearchModeNative, SearchTextArgumentsNative, TransferDirectionNative,
    TransferFileArgumentsNative, TrashFileArgumentsNative, WriteFileArgumentsNative,
    WriteFilePreconditionNative, MAX_WRITE_FILE_CONTENT_BYTES,
};
use crate::db::Database;
use crate::keychain::CredentialManager;
use crate::remote_sandbox::{AgentSftp, AgentSftpConnection, Binding, Control};

use super::{
    connection_for_remote_target, sha256_hex, AgentFileCheckpointNative,
    CheckpointOriginalMetadataNative, CheckpointStoreNative, CheckpointTargetKindNative,
    CheckpointTargetScopeNative, LoadedCheckpointNative,
};

const DEFAULT_READ_BYTES: u64 = 256 * 1024;
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const DEFAULT_PAGE_SIZE: usize = 100;
const MAX_SEARCH_FILES: usize = 10_000;
const MAX_SEARCH_BYTES: u64 = 32 * 1024 * 1024;
const MAX_SEARCH_LINE_BYTES: usize = 4_096;
const DEFAULT_TRANSFER_BYTES: u64 = 64 * 1024 * 1024;
const MAX_TRANSFER_BYTES: u64 = 256 * 1024 * 1024;
const MAX_EXACT_DIFF_BYTES: usize = 240 * 1024;

type ActiveFileOperationsNative = Arc<Mutex<HashMap<(String, String), CancellationToken>>>;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentCallPreviewNative {
    pub(crate) tool_name: String,
    pub(crate) target_id: String,
    pub(crate) summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) diff: Option<String>,
}

pub(super) struct FileToolOutputNative {
    pub(super) summary: String,
    pub(super) data: Value,
    pub(super) truncated: bool,
    pub(super) paths: Vec<String>,
}

#[derive(Clone, Default)]
pub(crate) struct FileOperationRegistryNative {
    operations: ActiveFileOperationsNative,
}

struct FileOperationGuardNative {
    registry: FileOperationRegistryNative,
    task_id: String,
    call_id: String,
    token: CancellationToken,
    sandbox: Option<Binding>,
    sandbox_sftp_started: Cell<bool>,
}

impl FileOperationRegistryNative {
    #[cfg(test)]
    fn begin(&self, task_id: &str, call_id: &str) -> Result<FileOperationGuardNative, String> {
        self.begin_with_policy(task_id, call_id, None, CancellationToken::new())
    }

    fn begin_with_policy(
        &self,
        task_id: &str,
        call_id: &str,
        sandbox: Option<&Binding>,
        token: CancellationToken,
    ) -> Result<FileOperationGuardNative, String> {
        let mut operations = self
            .operations
            .lock()
            .map_err(|_| "File operation registry is unavailable".to_string())?;
        let key = (task_id.to_string(), call_id.to_string());
        if operations.contains_key(&key) {
            return Err("File operation id is already active".into());
        }
        let token = token.child_token();
        operations.insert(key.clone(), token.clone());
        Ok(FileOperationGuardNative {
            registry: self.clone(),
            task_id: key.0,
            call_id: key.1,
            token,
            sandbox: sandbox.cloned(),
            sandbox_sftp_started: Cell::new(false),
        })
    }

    pub(super) fn cancel_task(&self, task_id: &str) -> Result<(), String> {
        let operations = self
            .operations
            .lock()
            .map_err(|_| "File operation registry is unavailable".to_string())?;
        for ((owner_task_id, _), flag) in operations.iter() {
            if owner_task_id == task_id {
                flag.cancel();
            }
        }
        Ok(())
    }
}

impl FileOperationGuardNative {
    fn ensure_active(&self) -> Result<(), String> {
        if self.token.is_cancelled() {
            Err(if self.sandbox_sftp_started.get() {
                crate::remote_sandbox::SFTP_UNCERTAIN.into()
            } else {
                "File operation was cancelled".into()
            })
        } else {
            Ok(())
        }
    }

    fn connect(
        &self,
        target: &AgentToolTargetNative,
        db: &Database,
        credentials: &CredentialManager,
        known_hosts: &Path,
    ) -> Result<AgentSftpConnection, String> {
        self.ensure_active()?;
        let connection = connection_for_remote_target(target, db, credentials)?;
        let binding = match &self.sandbox {
            Some(binding) => Some(binding.clone()),
            None => crate::remote_sandbox::binding_for_target(target, db, known_hosts)?,
        };
        let connection = AgentSftpConnection::connect(
            db,
            binding.as_ref(),
            &connection,
            known_hosts,
            Control::new(
                Instant::now() + Duration::from_secs(120),
                self.token.clone(),
            ),
        )?;
        if matches!(connection, AgentSftpConnection::Sandbox(_)) {
            self.sandbox_sftp_started.set(true);
        }
        Ok(connection)
    }
}

impl Drop for FileOperationGuardNative {
    fn drop(&mut self) {
        if let Ok(mut operations) = self.registry.operations.lock() {
            operations.remove(&(self.task_id.clone(), self.call_id.clone()));
        }
    }
}

pub(super) struct FileExecutionContextNative<'a> {
    pub(super) task_id: &'a str,
    pub(super) call: &'a AgentToolCallNative,
    pub(super) database: &'a Database,
    pub(super) credentials: &'a CredentialManager,
    pub(super) known_hosts_path: &'a Path,
    pub(super) checkpoint_root: &'a Path,
    pub(super) checkpoints: &'a CheckpointStoreNative,
    pub(super) operations: &'a FileOperationRegistryNative,
}

pub(super) fn preview_file_call_native(
    call: &AgentToolCallNative,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    sandbox: Option<&Binding>,
) -> Result<AgentCallPreviewNative, String> {
    let operations = FileOperationRegistryNative::default();
    let operation = operations.begin_with_policy(
        "preview",
        &call.call_id,
        sandbox,
        CancellationToken::new(),
    )?;
    if matches!(
        call.tool_name.as_str(),
        "read_file" | "list_directory" | "search_text"
    ) {
        if let AgentToolTargetNative::Local {
            cwd: Some(root), ..
        } = &call.target
        {
            // Reject an unusable root before presenting an approval that could
            // never safely execute. This reads metadata, not file contents.
            canonical_local_root(Path::new(root))?;
        }
    }
    match call.tool_name.as_str() {
        "trash_file" => {
            let path = validate_trash_file(call)?;
            let public_path = public_file_path(&call.target, &path.to_string_lossy());
            Ok(AgentCallPreviewNative {
                tool_name: call.tool_name.clone(),
                target_id: call.target.target_id().to_string(),
                summary: "Move one digest-checked regular file to the system trash. Restore using the operating system trash; no permanent-delete fallback.".into(),
                path: Some(public_path),
                diff: None,
            })
        }
        "write_file" => {
            let arguments = decode_write_file_arguments_native(&call.arguments)?;
            let preview = compute_write_preview(
                &call.target,
                &arguments,
                database,
                credentials,
                known_hosts_path,
                &operation,
            )?;
            let public_path = public_file_path(&call.target, &preview.path);
            Ok(AgentCallPreviewNative {
                tool_name: call.tool_name.clone(),
                target_id: call.target.target_id().to_string(),
                summary: format!(
                    "{} the exact reviewed UTF-8 file {}.",
                    if preview.before.is_some() {
                        "Replace"
                    } else {
                        "Create"
                    },
                    public_path
                ),
                path: Some(public_path),
                diff: preview.diff,
            })
        }
        "apply_patch" | "edit_file" => {
            let (preview, _) = compute_edit_call_preview(
                call,
                database,
                credentials,
                known_hosts_path,
                &operation,
            )?;
            let public_path = public_file_path(&call.target, &preview.path);
            Ok(AgentCallPreviewNative {
                tool_name: call.tool_name.clone(),
                target_id: call.target.target_id().to_string(),
                summary: format!("Apply the exact reviewed diff to {}.", public_path),
                path: Some(public_path),
                diff: Some(preview.diff),
            })
        }
        "transfer_file" => {
            let arguments: TransferFileArgumentsNative =
                serde_json::from_value(call.arguments.clone())
                    .map_err(|error| format!("Invalid transfer_file arguments: {error}"))?;
            Ok(AgentCallPreviewNative {
                tool_name: call.tool_name.clone(),
                target_id: call.target.target_id().to_string(),
                summary: format!(
                    "Native SFTP {:?}: {} -> {} (overwrite: {}).",
                    arguments.direction,
                    arguments.source_path,
                    arguments.destination_path,
                    arguments.overwrite
                ),
                path: Some(arguments.destination_path),
                diff: None,
            })
        }
        _ => Ok(AgentCallPreviewNative {
            tool_name: call.tool_name.clone(),
            target_id: call.target.target_id().to_string(),
            summary: format!("Execute native {}.", call.tool_name),
            path: call
                .arguments
                .get("path")
                .and_then(Value::as_str)
                .map(str::to_string),
            diff: None,
        }),
    }
}

#[cfg(test)]
pub(super) fn execute_file_tool_native(
    context: FileExecutionContextNative<'_>,
) -> Result<FileToolOutputNative, String> {
    execute_file_tool_with_policy(context, None, CancellationToken::new())
}

pub(super) fn execute_file_tool_with_policy(
    context: FileExecutionContextNative<'_>,
    sandbox: Option<&Binding>,
    token: CancellationToken,
) -> Result<FileToolOutputNative, String> {
    let operation = context.operations.begin_with_policy(
        context.task_id,
        &context.call.call_id,
        sandbox,
        token,
    )?;
    match context.call.tool_name.as_str() {
        "read_file" => execute_read_file(&context, &operation),
        "list_directory" => execute_list_directory(&context, &operation),
        "search_text" => execute_search_text(&context, &operation),
        "write_file" => execute_write_file(&context, &operation),
        "trash_file" => execute_trash_file(&context, &operation),
        "apply_patch" | "edit_file" => execute_apply_patch(&context, &operation),
        "transfer_file" => execute_transfer_file(&context, &operation),
        _ => Err("Tool has no native M2 file driver".into()),
    }
}

fn validate_trash_file(call: &AgentToolCallNative) -> Result<PathBuf, String> {
    let arguments: TrashFileArgumentsNative = serde_json::from_value(call.arguments.clone())
        .map_err(|error| format!("Invalid trash_file arguments: {error}"))?;
    let AgentToolTargetNative::Local {
        cwd: Some(root), ..
    } = &call.target
    else {
        return Err(
            "trash_file requires a frozen local workspace; remote deletion is not supported".into(),
        );
    };
    let root = canonical_local_root(Path::new(root))?;
    let path = resolve_local_existing(&root, &arguments.path, false)?;
    if super::call_policy::hard_delete_path_native(&path.to_string_lossy()) {
        return Err(
            "AGENT_CRITICAL_OPERATION_DENIED: system files cannot be moved to trash by the Agent"
                .into(),
        );
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options
        .open(&path)
        .map_err(|error| format!("Failed to inspect trash file: {error}"))?;
    let before = file
        .metadata()
        .map_err(|error| format!("Failed to inspect trash file: {error}"))?;
    if !before.is_file() || before.len() > MAX_FILE_BYTES {
        return Err("trash_file only accepts regular files up to 64 MiB".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Failed to verify trash file: {error}"))?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(
            "trash_file digest precondition failed: file exceeds maximum verifiable size; no file was moved."
                .into(),
        );
    }
    let actual_sha256 = sha256_hex(&bytes);
    if !actual_sha256.eq_ignore_ascii_case(&arguments.expected_sha256) {
        return Err(format!(
            "trash_file digest precondition failed (expected {}, actual {}); no file was moved. Read the current file before requesting deletion again.",
            arguments.expected_sha256, actual_sha256
        ));
    }
    let rechecked = resolve_local_existing(&root, &arguments.path, false)?;
    let after = fs::symlink_metadata(&rechecked)
        .map_err(|error| format!("Failed to revalidate trash file: {error}"))?;
    if rechecked != path
        || before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
    {
        return Err("trash_file target changed during verification; no file was moved".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if before.dev() != after.dev() || before.ino() != after.ino() {
            return Err("trash_file target identity changed; no file was moved".into());
        }
    }
    Ok(path)
}

fn move_local_file_to_trash(path: &Path) -> Result<(), String> {
    let trash_context = trash::TrashContext::new();
    #[cfg(target_os = "macos")]
    let trash_context = {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        let mut context = trash_context;
        // Avoid a second Finder automation permission prompt. Recovery is manual
        // from the system trash; this API does not guarantee Finder's Put Back.
        context.set_delete_method(DeleteMethod::NsFileManager);
        context
    };
    trash_context
        .delete(path)
        .map_err(|error| error.to_string())
}

fn execute_trash_file(
    context: &FileExecutionContextNative<'_>,
    operation: &FileOperationGuardNative,
) -> Result<FileToolOutputNative, String> {
    operation.ensure_active()?;
    let path = validate_trash_file(context.call)?;
    operation.ensure_active()?;
    // The platform trash operation is not interruptible or transactional. Never
    // fall back to remove_file, and never retry automatically after an error.
    move_local_file_to_trash(&path).map_err(|error| format!(
        "trash_file failed: {error}. No permanent-delete fallback was attempted. Inspect the source and system trash before retrying."
    ))?;
    let observed_path = path.to_string_lossy().into_owned();
    let public_path = public_file_path(&context.call.target, &observed_path);
    Ok(FileToolOutputNative {
        summary: "Moved the file to the system trash. Restore it using the operating system trash; no in-app undo is available.".into(),
        data: json!({"path": public_path, "trashed": true, "recovery": "systemTrash"}),
        truncated: false,
        paths: vec![observed_path],
    })
}

fn public_file_path(target: &AgentToolTargetNative, path: &str) -> String {
    match target {
        // Canonical Windows paths use a device prefix that PowerShell can resolve
        // but its script authorization manager cannot execute. Keep canonical
        // paths for validation and I/O; expose the existing portable path format.
        AgentToolTargetNative::Local { .. } if cfg!(windows) => {
            crate::portable_local_path(Path::new(path))
        }
        _ => path.to_string(),
    }
}

fn execute_read_file(
    context: &FileExecutionContextNative<'_>,
    operation: &FileOperationGuardNative,
) -> Result<FileToolOutputNative, String> {
    let arguments: ReadFileArgumentsNative = serde_json::from_value(context.call.arguments.clone())
        .map_err(|error| format!("Invalid read_file arguments: {error}"))?;
    let requested_limit = arguments
        .max_bytes
        .unwrap_or(DEFAULT_READ_BYTES)
        .min(1_048_576);
    let limit = if arguments.encoding == FileEncodingNative::Base64 {
        requested_limit.min(786_432)
    } else {
        requested_limit
    };
    let (path, bytes, metadata) = read_target_file(
        &context.call.target,
        &arguments.path,
        context.database,
        context.credentials,
        context.known_hosts_path,
        operation,
        MAX_FILE_BYTES,
    )?;
    let digest = sha256_hex(&bytes);
    if let Some(expected) = arguments
        .expected_sha256
        .as_deref()
        .filter(|expected| !expected.eq_ignore_ascii_case(&digest))
    {
        return Err(format!(
            "read_file digest precondition failed (expected {expected}, actual {digest})"
        ));
    }
    let requested_offset = arguments.offset.unwrap_or(0);
    let has_line_range = arguments.start_line.is_some() || arguments.end_line.is_some();
    if !has_line_range && requested_offset > bytes.len() as u64 {
        return Err("read_file offset is beyond the file".into());
    }
    if limit == 0 {
        return Err("read_file maxBytes must be a positive integer".into());
    }
    let mut offset = requested_offset as usize;
    let mut end = requested_offset
        .saturating_add(limit)
        .min(bytes.len() as u64) as usize;
    let is_binary = detect_binary(&bytes);
    let mut total_lines: Option<u64> = None;
    let mut observed_start_line: Option<u64> = None;
    let mut observed_end_line: Option<u64> = None;
    let mut has_more_lines: Option<bool> = None;
    let mut truncated = end < bytes.len();
    let content = match arguments.encoding {
        FileEncodingNative::Utf8 => {
            if is_binary {
                return Err("read_file refuses to decode binary content as UTF-8".into());
            }
            let text = std::str::from_utf8(&bytes)
                .map_err(|_| "read_file content is not valid UTF-8".to_string())?;
            let line_count = count_text_lines(text);
            total_lines = Some(line_count);
            if has_line_range {
                let start_line = arguments.start_line.unwrap_or(1);
                let requested_end = arguments.end_line.unwrap_or(line_count.max(start_line));
                if line_count == 0 {
                    offset = 0;
                    end = 0;
                    observed_start_line = Some(1);
                    observed_end_line = Some(0);
                    has_more_lines = Some(false);
                    truncated = false;
                    Some(String::new())
                } else if start_line > line_count {
                    return Err(format!(
                        "read_file startLine {start_line} is beyond the file (totalLines={line_count})"
                    ));
                } else {
                    let include_numbers = arguments.line_numbers.unwrap_or(true);
                    let target_end = requested_end.min(line_count);
                    let (rendered, slice_start, slice_end, actual_end_line, hit_byte_limit) =
                        slice_utf8_lines(
                            text,
                            start_line,
                            target_end,
                            limit as usize,
                            include_numbers,
                        )?;
                    offset = slice_start;
                    end = slice_end;
                    observed_start_line = Some(start_line);
                    observed_end_line = Some(actual_end_line);
                    let more = actual_end_line < line_count;
                    has_more_lines = Some(more);
                    truncated = hit_byte_limit || more;
                    Some(rendered)
                }
            } else {
                offset = text.floor_char_boundary(offset);
                end = text.floor_char_boundary(
                    (offset as u64).saturating_add(limit).min(text.len() as u64) as usize,
                );
                if end == offset && end < text.len() {
                    return Err("read_file maxBytes is too small for the next UTF-8 character; increase maxBytes or omit it to use the default page size".into());
                }
                truncated = end < bytes.len();
                let raw_slice = &text[offset..end];
                if arguments.line_numbers == Some(true) {
                    let base_line = count_newlines(&text[..offset]) + 1;
                    Some(format_slice_with_line_numbers(raw_slice, base_line))
                } else {
                    Some(raw_slice.to_string())
                }
            }
        }
        FileEncodingNative::Base64 => Some(STANDARD.encode(&bytes[offset..end])),
        FileEncodingNative::MetadataOnly => None,
    };
    let managed_root = managed_sandbox_root(context.checkpoint_root, &context.call.target);
    let sensitive = path_is_sensitive_in_root(&path, managed_root.as_deref());
    let mut data = json!({
        "path": public_file_path(&context.call.target, &path),
        "encoding": arguments.encoding,
        "byteLength": bytes.len(),
        "sha256": digest,
        "content": content,
        "offset": offset as u64,
        "readBytes": end.saturating_sub(offset),
        "nextOffset": end,
        "truncated": truncated,
        "isBinary": is_binary,
        "sensitive": sensitive,
        "untrusted": true,
        "permissions": metadata.permissions,
        "modifiedAtUnixMs": metadata.modified_unix_ms
    });
    if let Some(lines) = total_lines {
        data["totalLines"] = json!(lines);
    }
    if let Some(start) = observed_start_line {
        data["startLine"] = json!(start);
    }
    if let Some(end_line) = observed_end_line {
        data["endLine"] = json!(end_line);
    }
    if let Some(more) = has_more_lines {
        data["hasMoreLines"] = json!(more);
    }
    if !has_line_range && offset as u64 != requested_offset {
        data["alignedFromOffset"] = json!(requested_offset);
    }
    Ok(FileToolOutputNative {
        summary: "Read a bounded file through the native filesystem driver.".into(),
        data,
        truncated,
        paths: vec![path],
    })
}

fn execute_list_directory(
    context: &FileExecutionContextNative<'_>,
    operation: &FileOperationGuardNative,
) -> Result<FileToolOutputNative, String> {
    let arguments: ListDirectoryArgumentsNative =
        serde_json::from_value(context.call.arguments.clone())
            .map_err(|error| format!("Invalid list_directory arguments: {error}"))?;
    let managed_root = managed_sandbox_root(context.checkpoint_root, &context.call.target);
    let (observed_path, mut entries) = list_target_directory(
        &context.call.target,
        &arguments.path,
        arguments.include_hidden.unwrap_or(false),
        managed_root.as_deref(),
        context.database,
        context.credentials,
        context.known_hosts_path,
        operation,
    )?;
    for entry in &mut entries {
        entry.path = public_file_path(&context.call.target, &entry.path);
    }
    entries.sort_by(|left, right| left.path.cmp(&right.path));
    let digest = listing_digest(&entries)?;
    let offset = decode_cursor(arguments.cursor.as_deref(), &digest)?;
    let page_size = arguments.page_size.map_or(DEFAULT_PAGE_SIZE, usize::from);
    if offset > entries.len() {
        return Err("Directory cursor is outside the current listing".into());
    }
    let mut end = offset.saturating_add(page_size).min(entries.len());
    while end > offset
        && serde_json::to_vec(&entries[offset..end])
            .map_err(|error| format!("Failed to bound directory output: {error}"))?
            .len()
            > 240 * 1024
    {
        end -= 1;
    }
    if end == offset && offset < entries.len() {
        return Err("One directory entry exceeds the native output limit".into());
    }
    let next_cursor = (end < entries.len()).then(|| encode_cursor(end, &digest));
    let page = entries[offset..end].to_vec();
    let public_path = public_file_path(&context.call.target, &observed_path);
    Ok(FileToolOutputNative {
        summary: "Listed one bounded native directory page.".into(),
        data: json!({
            "path": public_path,
            "entries": page,
            "nextCursor": next_cursor,
            "sensitive": page.iter().any(|entry| entry.sensitive),
            "untrusted": true
        }),
        truncated: next_cursor.is_some(),
        paths: vec![observed_path],
    })
}

fn execute_search_text(
    context: &FileExecutionContextNative<'_>,
    operation: &FileOperationGuardNative,
) -> Result<FileToolOutputNative, String> {
    let arguments: SearchTextArgumentsNative =
        serde_json::from_value(context.call.arguments.clone())
            .map_err(|error| format!("Invalid search_text arguments: {error}"))?;
    let managed_root = managed_sandbox_root(context.checkpoint_root, &context.call.target);
    let (observed_root, mut matches, bounds_hit) = search_target(
        &context.call.target,
        &arguments,
        managed_root.as_deref(),
        context.database,
        context.credentials,
        context.known_hosts_path,
        operation,
    )?;
    for item in &mut matches {
        item.path = public_file_path(&context.call.target, &item.path);
    }
    matches.sort_by(|left, right| {
        left.path
            .cmp(&right.path)
            .then(left.line.cmp(&right.line))
            .then(left.column.cmp(&right.column))
    });
    let digest = listing_digest(&matches)?;
    let offset = decode_cursor(arguments.cursor.as_deref(), &digest)?;
    if offset > matches.len() {
        return Err("Search cursor is outside the current result set".into());
    }
    let page_size = usize::from(arguments.max_results.unwrap_or(100));
    let mut end = offset.saturating_add(page_size).min(matches.len());
    while end > offset
        && serde_json::to_vec(&matches[offset..end])
            .map_err(|error| format!("Failed to bound search output: {error}"))?
            .len()
            > 1_000_000
    {
        end -= 1;
    }
    if end == offset && offset < matches.len() {
        return Err("One search result exceeds the native output limit".into());
    }
    let next_cursor = (end < matches.len()).then(|| encode_cursor(end, &digest));
    let page = matches[offset..end].to_vec();
    let truncated = bounds_hit || next_cursor.is_some();
    let public_root = public_file_path(&context.call.target, &observed_root);
    Ok(FileToolOutputNative {
        summary: "Completed a bounded native text search.".into(),
        data: json!({
            "rootPath": public_root,
            "matches": page,
            "nextCursor": next_cursor,
            "truncated": truncated,
            "sensitive": page.iter().any(|entry| entry.sensitive),
            "untrusted": true
        }),
        truncated,
        paths: vec![observed_root],
    })
}

fn execute_write_file(
    context: &FileExecutionContextNative<'_>,
    operation: &FileOperationGuardNative,
) -> Result<FileToolOutputNative, String> {
    operation.ensure_active()?;
    let arguments = decode_write_file_arguments_native(&context.call.arguments)?;
    let preview = compute_write_preview(
        &context.call.target,
        &arguments,
        context.database,
        context.credentials,
        context.known_hosts_path,
        operation,
    )?;
    let operation_name = if preview.before.is_some() {
        "replace"
    } else {
        "create"
    };
    let checkpoint = checkpoint_target_file(
        context,
        &preview.path,
        preview.before.as_deref(),
        preview.metadata.clone(),
    )?;
    if let Err(error) = operation.ensure_active().and_then(|()| {
        write_target_file(
            &context.call.target,
            &preview.path,
            &preview.after,
            preview.before_sha256.as_deref(),
            true,
            None,
            context.database,
            context.credentials,
            context.known_hosts_path,
            operation,
        )
    }) {
        discard_checkpoint_on_error(context, checkpoint.as_ref());
        return Err(error);
    }
    let (_, verified, _) = read_target_file(
        &context.call.target,
        &preview.path,
        context.database,
        context.credentials,
        context.known_hosts_path,
        operation,
        MAX_FILE_BYTES,
    )?;
    if sha256_hex(&verified) != preview.after_sha256 || verified != preview.after {
        return Err("write_file write verification failed".into());
    }
    if let Some(checkpoint) = &checkpoint {
        if let Err(error) = context.checkpoints.record_post_write_sha256(
            context.checkpoint_root,
            context.task_id,
            &checkpoint.checkpoint_id,
            &preview.after_sha256,
        ) {
            log::warn!(
                "Failed to record post-write digest for checkpoint {}: {error}",
                checkpoint.checkpoint_id
            );
        }
    }
    let mut data = json!({
        "written": true,
        "operation": operation_name,
        "path": public_file_path(&context.call.target, &preview.path),
        "byteLength": preview.after.len(),
        "beforeSha256": preview.before_sha256,
        "afterSha256": preview.after_sha256,
        "verified": true
    });
    if let (Some(map), Some(checkpoint)) = (data.as_object_mut(), checkpoint) {
        map.insert("checkpointId".into(), json!(checkpoint.checkpoint_id));
    }
    let syntax_warning = check_structured_syntax_warning(&preview.path, &verified);
    let summary = if let Some(warning) = &syntax_warning {
        if let Some(map) = data.as_object_mut() {
            map.insert("syntaxWarning".into(), json!(warning));
        }
        format!("Wrote, re-read, and verified the exact UTF-8 file. Syntax warning: {warning}")
    } else {
        "Wrote, re-read, and verified the exact UTF-8 file.".into()
    };
    Ok(FileToolOutputNative {
        summary,
        data,
        truncated: false,
        paths: vec![preview.path],
    })
}

fn execute_apply_patch(
    context: &FileExecutionContextNative<'_>,
    operation: &FileOperationGuardNative,
) -> Result<FileToolOutputNative, String> {
    operation.ensure_active()?;
    let (preview, dry_run) = compute_edit_call_preview(
        context.call,
        context.database,
        context.credentials,
        context.known_hosts_path,
        operation,
    )?;
    if dry_run {
        return Ok(FileToolOutputNative {
            summary: "Validated the exact patch without writing.".into(),
            data: json!({
                "applied": false,
                "diff": preview.diff,
                "files": [{
                    "path": public_file_path(&context.call.target, &preview.path),
                    "beforeSha256": preview.before_sha256,
                    "afterSha256": preview.after_sha256
                }]
            }),
            truncated: false,
            paths: vec![preview.path],
        });
    }
    let checkpoint = checkpoint_target_file(
        context,
        &preview.path,
        Some(&preview.before),
        preview.metadata.clone(),
    )?;
    if let Err(error) = operation.ensure_active().and_then(|()| {
        write_target_file(
            &context.call.target,
            &preview.path,
            &preview.after,
            Some(&preview.before_sha256),
            false,
            None,
            context.database,
            context.credentials,
            context.known_hosts_path,
            operation,
        )
    }) {
        discard_checkpoint_on_error(context, checkpoint.as_ref());
        return Err(error);
    }
    let (_, verified, _) = read_target_file(
        &context.call.target,
        &preview.path,
        context.database,
        context.credentials,
        context.known_hosts_path,
        operation,
        MAX_FILE_BYTES,
    )?;
    if sha256_hex(&verified) != preview.after_sha256 || verified != preview.after {
        return Err(format!(
            "{} write verification failed",
            context.call.tool_name
        ));
    }
    if let Some(checkpoint) = &checkpoint {
        if let Err(error) = context.checkpoints.record_post_write_sha256(
            context.checkpoint_root,
            context.task_id,
            &checkpoint.checkpoint_id,
            &preview.after_sha256,
        ) {
            log::warn!(
                "Failed to record post-write digest for checkpoint {}: {error}",
                checkpoint.checkpoint_id
            );
        }
    }
    let mut data = json!({
        "applied": true,
        "diff": preview.diff,
        "verified": true,
        "files": [{
            "path": public_file_path(&context.call.target, &preview.path),
            "beforeSha256": preview.before_sha256,
            "afterSha256": preview.after_sha256
        }]
    });
    if let (Some(map), Some(checkpoint)) = (data.as_object_mut(), checkpoint) {
        map.insert("checkpointId".into(), json!(checkpoint.checkpoint_id));
    }
    let syntax_warning = check_structured_syntax_warning(&preview.path, &verified);
    let summary = if let Some(warning) = &syntax_warning {
        if let Some(map) = data.as_object_mut() {
            map.insert("syntaxWarning".into(), json!(warning));
        }
        format!("Applied, re-read, and verified the exact native patch. Syntax warning: {warning}")
    } else {
        "Applied, re-read, and verified the exact native patch.".into()
    };
    Ok(FileToolOutputNative {
        summary,
        data,
        truncated: false,
        paths: vec![preview.path],
    })
}

fn execute_transfer_file(
    context: &FileExecutionContextNative<'_>,
    operation: &FileOperationGuardNative,
) -> Result<FileToolOutputNative, String> {
    let arguments: TransferFileArgumentsNative =
        serde_json::from_value(context.call.arguments.clone())
            .map_err(|error| format!("Invalid transfer_file arguments: {error}"))?;
    let expected = arguments
        .expected_sha256
        .as_deref()
        .ok_or_else(|| "transfer_file requires an expected source digest".to_string())?
        .to_ascii_lowercase();
    let expected = expected.as_str();
    let max_bytes = arguments
        .max_bytes
        .unwrap_or(DEFAULT_TRANSFER_BYTES)
        .min(MAX_TRANSFER_BYTES);
    let AgentToolTargetNative::Remote {
        root_path: Some(remote_root),
        local_root: Some(local_root),
        ..
    } = &context.call.target
    else {
        return Err(
            "Native SFTP transfer requires a remote target with remote and local roots".into(),
        );
    };
    let connected = operation.connect(
        &context.call.target,
        context.database,
        context.credentials,
        context.known_hosts_path,
    )?;
    let sftp = &connected.sftp();
    let remote_root = resolve_remote_root(sftp, remote_root)?;
    let local_root = canonical_local_root(Path::new(local_root))?;

    let (source_path, destination_path, observed_destination_path, bytes, checkpoint) =
        match arguments.direction {
            TransferDirectionNative::Upload => {
                let local_source =
                    resolve_local_existing(&local_root, &arguments.source_path, false)?;
                let bytes = read_local_bounded(&local_source, max_bytes, operation)?;
                let actual = sha256_hex(&bytes);
                if actual != expected {
                    return Err(format!(
                    "transfer_file source digest precondition failed (expected {expected}, actual {actual})"
                ));
                }
                let remote_destination =
                    resolve_remote_path(sftp, &remote_root, &arguments.destination_path, true)?;
                let existing =
                    read_remote_optional(sftp, &remote_destination, max_bytes, operation)?;
                validate_overwrite_precondition(&arguments, existing.as_deref())?;
                let checkpoint = checkpoint_target_file_with_kind(
                    context,
                    &remote_destination,
                    existing.as_deref(),
                    CheckpointOriginalMetadataNative::default(),
                    CheckpointTargetKindNative::Remote,
                )?;
                if let Err(error) = write_remote_atomic(
                    sftp,
                    &remote_root,
                    &remote_destination,
                    &bytes,
                    existing.as_deref().map(sha256_hex).as_deref(),
                    false,
                    None,
                    operation,
                ) {
                    discard_checkpoint_on_error(context, Some(&checkpoint));
                    return Err(error);
                }
                let verified =
                    read_remote_bounded(sftp, &remote_destination, max_bytes, operation)?;
                if sha256_hex(&verified) != expected {
                    return Err("Remote upload digest verification failed".into());
                }
                if let Err(error) = context.checkpoints.record_post_write_sha256(
                    context.checkpoint_root,
                    context.task_id,
                    &checkpoint.checkpoint_id,
                    expected,
                ) {
                    log::warn!(
                        "Failed to record post-write digest for checkpoint {}: {error}",
                        checkpoint.checkpoint_id
                    );
                }
                (
                    if cfg!(windows) {
                        crate::portable_local_path(&local_source)
                    } else {
                        local_source.to_string_lossy().to_string()
                    },
                    remote_destination.clone(),
                    remote_destination,
                    bytes,
                    checkpoint,
                )
            }
            TransferDirectionNative::Download => {
                let remote_source =
                    resolve_remote_path(sftp, &remote_root, &arguments.source_path, false)?;
                let bytes = read_remote_bounded(sftp, &remote_source, max_bytes, operation)?;
                let actual = sha256_hex(&bytes);
                if actual != expected {
                    return Err(format!(
                    "transfer_file source digest precondition failed (expected {expected}, actual {actual})"
                ));
                }
                let local_destination =
                    resolve_local_destination(&local_root, &arguments.destination_path)?;
                let existing = read_local_optional(&local_destination, max_bytes, operation)?;
                validate_overwrite_precondition(&arguments, existing.as_deref())?;
                let checkpoint = checkpoint_target_file_with_kind(
                    context,
                    &local_destination.to_string_lossy(),
                    existing.as_deref(),
                    local_metadata(&local_destination).unwrap_or_default(),
                    CheckpointTargetKindNative::Local,
                )?;
                if let Err(error) = write_local_atomic(
                    &local_root,
                    &local_destination,
                    &bytes,
                    existing.as_deref().map(sha256_hex).as_deref(),
                    operation,
                ) {
                    discard_checkpoint_on_error(context, Some(&checkpoint));
                    return Err(error);
                }
                let verified = read_local_bounded(&local_destination, max_bytes, operation)?;
                if sha256_hex(&verified) != expected {
                    return Err("Local download digest verification failed".into());
                }
                if let Err(error) = context.checkpoints.record_post_write_sha256(
                    context.checkpoint_root,
                    context.task_id,
                    &checkpoint.checkpoint_id,
                    expected,
                ) {
                    log::warn!(
                        "Failed to record post-write digest for checkpoint {}: {error}",
                        checkpoint.checkpoint_id
                    );
                }
                (
                    remote_source,
                    if cfg!(windows) {
                        crate::portable_local_path(&local_destination)
                    } else {
                        local_destination.to_string_lossy().to_string()
                    },
                    local_destination.to_string_lossy().to_string(),
                    bytes,
                    checkpoint,
                )
            }
        };
    Ok(FileToolOutputNative {
        summary: "Transferred the file with native SFTP and verified its digest.".into(),
        data: json!({
            "direction": arguments.direction,
            "sourcePath": source_path,
            "destinationPath": destination_path,
            "bytesTransferred": bytes.len(),
            "sha256": expected,
            "checkpointId": checkpoint.checkpoint_id,
            "verified": true
        }),
        truncated: false,
        paths: vec![observed_destination_path],
    })
}

fn validate_overwrite_precondition(
    arguments: &TransferFileArgumentsNative,
    existing: Option<&[u8]>,
) -> Result<(), String> {
    match existing {
        None => {
            if arguments.destination_sha256.is_some() {
                Err("Transfer destination disappeared before write".into())
            } else {
                Ok(())
            }
        }
        Some(_) if !arguments.overwrite => Err("Transfer destination already exists".into()),
        Some(content) => {
            let expected = arguments.destination_sha256.as_deref().ok_or_else(|| {
                "Overwrite requires the destination digest precondition".to_string()
            })?;
            let actual = sha256_hex(content);
            if !actual.eq_ignore_ascii_case(expected) {
                Err(format!(
                    "Transfer destination digest precondition failed (expected {expected}, actual {actual})"
                ))
            } else {
                Ok(())
            }
        }
    }
}

#[derive(Clone)]
struct WritePreviewNative {
    path: String,
    before: Option<Vec<u8>>,
    after: Vec<u8>,
    before_sha256: Option<String>,
    after_sha256: String,
    diff: Option<String>,
    metadata: CheckpointOriginalMetadataNative,
}

fn compute_write_preview(
    target: &AgentToolTargetNative,
    arguments: &WriteFileArgumentsNative,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    operation: &FileOperationGuardNative,
) -> Result<WritePreviewNative, String> {
    let (path, before, metadata) = read_write_destination(
        target,
        &arguments.path,
        database,
        credentials,
        known_hosts_path,
        operation,
        MAX_FILE_BYTES,
    )?;
    let before_sha256 = before.as_deref().map(sha256_hex);
    match &arguments.precondition {
        WriteFilePreconditionNative::MustNotExist(precondition) => {
            if !precondition.must_not_exist {
                return Err("write_file mustNotExist precondition must be true".into());
            }
            if before.is_some() {
                return Err("write_file destination already exists; no file was changed. Read the current file with read_file and use edit_file, apply_patch, or write_file with precondition {\"sha256\":\"<digest>\"} to modify an existing file.".into());
            }
        }
        WriteFilePreconditionNative::MatchSha256(precondition) => {
            let Some(actual) = before_sha256.as_deref() else {
                return Err("write_file destination does not exist".into());
            };
            if !actual.eq_ignore_ascii_case(&precondition.sha256) {
                return Err(format!(
                    "write_file digest precondition failed (expected {}, actual {}); no file was changed. Verify the current file before retrying.",
                    precondition.sha256, actual
                ));
            }
        }
    }
    crate::agent_runtime::validate_file_text_native(
        "write_file",
        "content",
        &arguments.content,
        MAX_WRITE_FILE_CONTENT_BYTES,
    )?;
    let before_text = match before.as_deref() {
        Some(bytes) => std::str::from_utf8(bytes)
            .map_err(|_| "write_file only replaces UTF-8 text files".to_string())?,
        None => "",
    };
    if before.is_some() && before_text == arguments.content {
        return Err("write_file produces no change".into());
    }
    let after = arguments.content.as_bytes().to_vec();
    let exact_diff = diffy::create_patch(before_text, &arguments.content).to_string();
    let diff = if exact_diff.trim().is_empty() {
        if before.is_none() && after.is_empty() {
            None
        } else {
            return Err("write_file produces no change".into());
        }
    } else {
        if exact_diff.len() > MAX_EXACT_DIFF_BYTES {
            return Err(format!("write_file diff_too_large: exact diff has {} UTF-8 bytes; maximum is {MAX_EXACT_DIFF_BYTES}. No file was changed. Use read_file plus focused apply_patch or edit_file increments instead of replacing the whole file.", exact_diff.len()));
        }
        Some(exact_diff)
    };
    Ok(WritePreviewNative {
        path,
        before,
        after_sha256: sha256_hex(&after),
        after,
        before_sha256,
        diff,
        metadata,
    })
}

#[derive(Clone)]
struct PatchPreviewNative {
    path: String,
    before: Vec<u8>,
    after: Vec<u8>,
    before_sha256: String,
    after_sha256: String,
    diff: String,
    metadata: CheckpointOriginalMetadataNative,
}

fn compute_edit_call_preview(
    call: &AgentToolCallNative,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    operation: &FileOperationGuardNative,
) -> Result<(PatchPreviewNative, bool), String> {
    if call.tool_name == "apply_patch" {
        let arguments: ApplyPatchArgumentsNative =
            serde_json::from_value(call.arguments.clone())
                .map_err(|error| format!("Invalid apply_patch arguments: {error}"))?;
        return compute_patch_preview(
            &call.target,
            &arguments,
            database,
            credentials,
            known_hosts_path,
            operation,
        )
        .map(|preview| (preview, arguments.dry_run.unwrap_or(false)));
    }
    crate::agent_runtime::validate_tool_arguments_native("edit_file", &call.arguments)?;
    let arguments: EditFileArgumentsNative = serde_json::from_value(call.arguments.clone())
        .map_err(|error| format!("Invalid edit_file arguments: {error}"))?;
    let (_, before, _) = read_target_file(
        &call.target,
        &arguments.path,
        database,
        credentials,
        known_hosts_path,
        operation,
        MAX_FILE_BYTES,
    )?;
    let actual = sha256_hex(&before);
    if !actual.eq_ignore_ascii_case(&arguments.precondition.sha256) {
        return Err(format!(
            "edit_file digest precondition failed (expected {}, actual {}); read the current file before editing again. No file was changed.",
            arguments.precondition.sha256, actual
        ));
    }
    let text = std::str::from_utf8(&before)
        .map_err(|_| "edit_file only supports UTF-8 text files".to_string())?;
    let edits = arguments.normalized_edits()?;
    let is_batch = arguments.edits.is_some();
    let mut current = text.to_string();
    for (index, item) in edits.iter().enumerate() {
        let prefix = if is_batch {
            format!("edit_file edits[{index}]")
        } else {
            "edit_file".to_string()
        };
        let Some(start) = current.find(&item.old_string) else {
            let hint = find_near_match_hint(&current, &item.old_string);
            return Err(match hint {
                Some(snippet) => format!(
                    "{prefix} oldString was not found; no file was changed. Closest lines in current file:\n{snippet}"
                ),
                None => format!(
                    "{prefix} oldString was not found; read the current file and use exact text. No file was changed."
                ),
            });
        };
        let replace_all = item.replace_all.unwrap_or(false);
        if !replace_all && current.rfind(&item.old_string) != Some(start) {
            return Err(format!(
                "{prefix} oldString is not unique; include more surrounding context or pass replaceAll: true. No file was changed."
            ));
        }
        current = if replace_all {
            current.replace(&item.old_string, &item.new_string)
        } else {
            current.replacen(&item.old_string, &item.new_string, 1)
        };
        if current.len() as u64 > MAX_FILE_BYTES {
            return Err("edit_file result exceeds the native file size limit".into());
        }
    }
    let after = current;
    let patch = diffy::create_patch(text, &after).to_string();
    if patch.len() > MAX_EXACT_DIFF_BYTES {
        return Err("edit_file exact diff exceeds the native output limit".into());
    }
    // Reuse the digest-bound patch preview and commit path. Its second read
    // rejects a concurrent change before review, and commit rechecks the digest.
    compute_patch_preview(
        &call.target,
        &ApplyPatchArgumentsNative {
            patch,
            preconditions: vec![PatchPreconditionNative {
                path: arguments.path,
                sha256: arguments.precondition.sha256,
            }],
            dry_run: None,
        },
        database,
        credentials,
        known_hosts_path,
        operation,
    )
    .map(|preview| (preview, false))
}

fn compute_patch_preview(
    target: &AgentToolTargetNative,
    arguments: &ApplyPatchArgumentsNative,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    operation: &FileOperationGuardNative,
) -> Result<PatchPreviewNative, String> {
    if arguments.preconditions.len() != 1 {
        return Err("M2 apply_patch accepts exactly one digest-bound file per call".into());
    }
    let precondition = &arguments.preconditions[0];
    let (path, before, metadata) = read_target_file(
        target,
        &precondition.path,
        database,
        credentials,
        known_hosts_path,
        operation,
        MAX_FILE_BYTES,
    )?;
    let before_sha256 = sha256_hex(&before);
    if !before_sha256.eq_ignore_ascii_case(&precondition.sha256) {
        return Err(format!(
            "apply_patch digest precondition failed (expected {}, actual {}); no file was changed. Read the current file with read_file and rebuild the patch using its returned SHA-256; do not guess the digest.",
            precondition.sha256, before_sha256
        ));
    }
    let before_text = std::str::from_utf8(&before)
        .map_err(|_| "apply_patch only supports UTF-8 text files".to_string())?;
    let after_text = match diffy::Patch::from_str(&arguments.patch) {
        Ok(patch) => diffy::apply(before_text, &patch).map_err(|error| {
            format!("apply_patch diff does not match the file: {error}. No file was changed. Read the current file and rebuild the patch from its exact content and SHA-256.")
        })?,
        Err(original_error) => {
            let invalid_error = || {
                format!("apply_patch diff is invalid: {original_error}. No file was changed. Supply standard unified diff with ---/+++ headers and @@ -old_start,old_count +new_start,new_count @@ hunks whose counts match their lines; not SEARCH/REPLACE or *** Begin Patch syntax.")
            };
            let Some(recalibrated) = recalibrate_unified_diff_hunk_counts(&arguments.patch) else {
                return Err(invalid_error());
            };
            let patch = diffy::Patch::from_str(&recalibrated).map_err(|_| invalid_error())?;
            diffy::apply(before_text, &patch).map_err(|_| invalid_error())?
        }
    };
    let after = after_text.into_bytes();
    if after == before {
        return Err("apply_patch produces no change; no file was written. Read the relevant lines to check whether the requested change is already present; otherwise supply a patch with actual additions or deletions.".into());
    }
    if after.len() as u64 > MAX_FILE_BYTES {
        return Err("Patched file exceeds the native size limit".into());
    }
    let diff = diffy::create_patch(before_text, std::str::from_utf8(&after).unwrap()).to_string();
    if diff.len() > MAX_EXACT_DIFF_BYTES {
        return Err("apply_patch exact diff exceeds the native output limit".into());
    }
    Ok(PatchPreviewNative {
        path,
        before,
        after_sha256: sha256_hex(&after),
        after,
        before_sha256,
        diff,
        metadata,
    })
}

type ParsedHunkHeader<'a> = (usize, Option<usize>, usize, Option<usize>, &'a str);

fn parse_hunk_header_starts(header: &str) -> Option<ParsedHunkHeader<'_>> {
    let rest = header.strip_prefix("@@ -")?;
    let (ranges, after) = rest.split_once(" @@")?;
    let (old_part, new_part) = ranges.split_once(" +")?;
    let (old_start, old_count) = match old_part.split_once(',') {
        Some((s, c)) => (s.parse::<usize>().ok()?, Some(c.parse::<usize>().ok()?)),
        None => (old_part.parse::<usize>().ok()?, None),
    };
    let (new_start, new_count) = match new_part.split_once(',') {
        Some((s, c)) => (s.parse::<usize>().ok()?, Some(c.parse::<usize>().ok()?)),
        None => (new_part.parse::<usize>().ok()?, None),
    };
    Some((old_start, old_count, new_start, new_count, after))
}

fn recalibrate_unified_diff_hunk_counts(raw: &str) -> Option<String> {
    let lines: Vec<&str> = raw.split_inclusive('\n').collect();
    if lines.is_empty() {
        return None;
    }
    let mut output = String::with_capacity(raw.len() + 32);
    let mut index = 0;
    let mut changed = false;
    let mut saw_hunk = false;
    while index < lines.len() {
        let line = lines[index];
        let trimmed = line.trim_end_matches(['\r', '\n']);
        let eol = &line[trimmed.len()..];
        if let Some((old_start, old_count, new_start, new_count, tail)) =
            parse_hunk_header_starts(trimmed)
        {
            saw_hunk = true;
            index += 1;
            let body_start = index;
            let mut actual_old = 0usize;
            let mut actual_new = 0usize;
            while index < lines.len() {
                let body = lines[index];
                let body_trimmed = body.trim_end_matches(['\r', '\n']);
                if body_trimmed.starts_with("@@ -") || body_trimmed.starts_with("diff --git ") {
                    break;
                }
                if body_trimmed.starts_with(' ') {
                    actual_old += 1;
                    actual_new += 1;
                } else if body_trimmed.starts_with('-') {
                    actual_old += 1;
                } else if body_trimmed.starts_with('+') {
                    actual_new += 1;
                } else if body_trimmed.starts_with('\\') {
                    // "\ No newline at end of file" does not count toward line totals.
                } else if body_trimmed.is_empty()
                    && lines[index..]
                        .iter()
                        .all(|rest| rest.trim_end_matches(['\r', '\n']).is_empty())
                {
                    break;
                } else {
                    return None;
                }
                index += 1;
            }
            if actual_old == 0 && actual_new == 0 {
                return None;
            }
            let declared_old = old_count.unwrap_or(1);
            let declared_new = new_count.unwrap_or(1);
            if declared_old != actual_old || declared_new != actual_new {
                changed = true;
                output.push_str(&format!(
                    "@@ -{old_start},{actual_old} +{new_start},{actual_new} @@{tail}{eol}"
                ));
            } else {
                output.push_str(line);
            }
            for body_line in &lines[body_start..index] {
                output.push_str(body_line);
            }
        } else {
            output.push_str(line);
            index += 1;
        }
    }
    if saw_hunk && changed {
        Some(output)
    } else {
        None
    }
}

const MAX_CHECKPOINT_PREVIEW_DIFF_BYTES: usize = 128 * 1024;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileCheckpointDiffPreview {
    pub(crate) checkpoint_id: String,
    pub(crate) target_path: String,
    pub(crate) target_kind: CheckpointTargetKindNative,
    pub(crate) existed_before: bool,
    pub(crate) current_exists: bool,
    pub(crate) unchanged: bool,
    pub(crate) modified_after_agent: bool,
    pub(crate) is_binary: bool,
    pub(crate) truncated: bool,
    pub(crate) unified_diff: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileCheckpointRestoreResult {
    pub(crate) checkpoint: AgentFileCheckpointNative,
    pub(crate) action: &'static str,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileCheckpointBatchFailure {
    pub(crate) checkpoint_id: String,
    pub(crate) target_path: Option<String>,
    pub(crate) error: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileCheckpointBatchRestoreResult {
    pub(crate) restored: Vec<FileCheckpointRestoreResult>,
    pub(crate) conflicts: Vec<String>,
    pub(crate) failed: Vec<FileCheckpointBatchFailure>,
}

fn checkpoint_target_scope(target: &AgentToolTargetNative) -> Option<CheckpointTargetScopeNative> {
    match target {
        AgentToolTargetNative::Local { cwd, .. } => {
            Some(CheckpointTargetScopeNative::Local { cwd: cwd.clone() })
        }
        AgentToolTargetNative::Remote {
            profile_id,
            host,
            port,
            username,
            root_path,
            local_root,
            ..
        } => Some(CheckpointTargetScopeNative::Remote {
            profile_id: profile_id.clone(),
            host: host.clone(),
            port: *port,
            username: username.clone(),
            root_path: root_path.clone(),
            local_root: local_root.clone(),
        }),
        AgentToolTargetNative::Process { .. } => None,
    }
}

fn resolve_checkpoint_execution_target(
    loaded: &LoadedCheckpointNative,
    target: &AgentToolTargetNative,
) -> Result<AgentToolTargetNative, String> {
    let snapshot = &loaded.snapshot;
    let Some(active_scope) = checkpoint_target_scope(target) else {
        return Err(format!(
            "CHECKPOINT_TARGET_MISMATCH: checkpoint {} requires a local or remote file target",
            snapshot.checkpoint_id
        ));
    };
    let target_matches = match loaded.target_scope.as_ref() {
        Some(recorded_scope) => recorded_scope == &active_scope,
        None => snapshot.target_id == target.target_id(),
    };
    if !target_matches {
        return Err(format!(
            "CHECKPOINT_TARGET_MISMATCH: checkpoint {} does not match the active session target",
            snapshot.checkpoint_id
        ));
    }
    match (target, snapshot.target_kind) {
        (AgentToolTargetNative::Local { .. }, CheckpointTargetKindNative::Local)
        | (AgentToolTargetNative::Remote { .. }, CheckpointTargetKindNative::Remote) => {
            Ok(target.clone())
        }
        (
            AgentToolTargetNative::Remote {
                target_id,
                session_id,
                local_root: Some(local_root),
                ..
            },
            CheckpointTargetKindNative::Local,
        ) => Ok(AgentToolTargetNative::Local {
            target_id: target_id.clone(),
            session_id: session_id.clone(),
            cwd: Some(local_root.clone()),
        }),
        _ => Err(format!(
            "CHECKPOINT_TARGET_MISMATCH: checkpoint {} does not match the active session target",
            snapshot.checkpoint_id
        )),
    }
}

fn compare_checkpoints_chronologically(
    left: &AgentFileCheckpointNative,
    left_idx: usize,
    right: &AgentFileCheckpointNative,
    right_idx: usize,
) -> std::cmp::Ordering {
    left.created_at_unix_ms
        .cmp(&right.created_at_unix_ms)
        .then_with(|| {
            if left.post_write_sha256.is_some()
                && left.post_write_sha256 == right.original_sha256
                && right.post_write_sha256 != left.original_sha256
            {
                std::cmp::Ordering::Less
            } else if right.post_write_sha256.is_some()
                && right.post_write_sha256 == left.original_sha256
                && left.post_write_sha256 != right.original_sha256
            {
                std::cmp::Ordering::Greater
            } else {
                // `list_for_task` returns newest-first, so larger input index is older.
                right_idx.cmp(&left_idx)
            }
        })
}

fn path_chain_context(
    checkpoint_root: &Path,
    checkpoints: &CheckpointStoreNative,
    task_id: &str,
    target_checkpoint: &AgentFileCheckpointNative,
) -> Result<(Option<String>, Vec<String>), String> {
    let mut same_path: Vec<(usize, AgentFileCheckpointNative)> = checkpoints
        .list_for_task(checkpoint_root, task_id)?
        .into_iter()
        .enumerate()
        .filter(|(_, item)| {
            item.target_kind == target_checkpoint.target_kind
                && item.target_path == target_checkpoint.target_path
        })
        .collect();
    same_path.sort_by(|(left_idx, left), (right_idx, right)| {
        compare_checkpoints_chronologically(left, *left_idx, right, *right_idx)
    });
    let Some(pos) = same_path
        .iter()
        .position(|(_, item)| item.checkpoint_id == target_checkpoint.checkpoint_id)
    else {
        return Ok((target_checkpoint.post_write_sha256.clone(), Vec::new()));
    };
    let tail = &same_path[pos..];
    let expected_post_write_sha = tail
        .iter()
        .rev()
        .find(|(_, item)| item.restored_at_unix_ms.is_none() && item.post_write_sha256.is_some())
        .and_then(|(_, item)| item.post_write_sha256.clone())
        .or_else(|| target_checkpoint.post_write_sha256.clone());
    let newer_ids = tail
        .iter()
        .skip(1)
        .map(|(_, item)| item.checkpoint_id.clone())
        .collect();
    Ok((expected_post_write_sha, newer_ids))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn preview_file_checkpoint_native(
    checkpoint_root: &Path,
    checkpoints: &CheckpointStoreNative,
    operations: &FileOperationRegistryNative,
    task_id: &str,
    checkpoint_id: &str,
    target: &AgentToolTargetNative,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    sandbox: Option<&Binding>,
) -> Result<FileCheckpointDiffPreview, String> {
    let loaded = checkpoints.load(checkpoint_root, task_id, checkpoint_id)?;
    let io_target = resolve_checkpoint_execution_target(&loaded, target)?;
    let (expected_post_write_sha, _) =
        path_chain_context(checkpoint_root, checkpoints, task_id, &loaded.snapshot)?;
    let operation = operations.begin_with_policy(
        task_id,
        &format!(
            "checkpoint-preview-{checkpoint_id}-{}",
            Uuid::new_v4().simple()
        ),
        sandbox,
        CancellationToken::new(),
    )?;
    let (_, current_bytes, _) = read_write_destination(
        &io_target,
        &loaded.snapshot.target_path,
        database,
        credentials,
        known_hosts_path,
        &operation,
        MAX_TRANSFER_BYTES,
    )?;
    let existed_before = loaded.original_bytes.is_some();
    let current_exists = current_bytes.is_some();
    let unchanged = current_bytes == loaded.original_bytes;
    let current_sha = current_bytes.as_deref().map(sha256_hex);
    let modified_after_agent = !unchanged
        && expected_post_write_sha
            .as_deref()
            .is_some_and(|expected| current_sha.as_deref() != Some(expected));
    let is_binary = current_bytes
        .as_deref()
        .is_some_and(|b| b.contains(&0) || std::str::from_utf8(b).is_err())
        || loaded
            .original_bytes
            .as_deref()
            .is_some_and(|b| b.contains(&0) || std::str::from_utf8(b).is_err());
    if is_binary || unchanged {
        return Ok(FileCheckpointDiffPreview {
            checkpoint_id: loaded.snapshot.checkpoint_id,
            target_path: loaded.snapshot.target_path,
            target_kind: loaded.snapshot.target_kind,
            existed_before,
            current_exists,
            unchanged,
            modified_after_agent,
            is_binary,
            truncated: false,
            unified_diff: String::new(),
        });
    }
    let current_text = current_bytes
        .as_deref()
        .and_then(|b| std::str::from_utf8(b).ok())
        .unwrap_or_default();
    let original_text = loaded
        .original_bytes
        .as_deref()
        .and_then(|b| std::str::from_utf8(b).ok())
        .unwrap_or_default();
    let mut unified = diffy::create_patch(current_text, original_text).to_string();
    let mut truncated = false;
    if unified.len() > MAX_CHECKPOINT_PREVIEW_DIFF_BYTES {
        let mut end = MAX_CHECKPOINT_PREVIEW_DIFF_BYTES;
        while end > 0 && !unified.is_char_boundary(end) {
            end -= 1;
        }
        unified.truncate(end);
        truncated = true;
    }
    Ok(FileCheckpointDiffPreview {
        checkpoint_id: loaded.snapshot.checkpoint_id,
        target_path: loaded.snapshot.target_path,
        target_kind: loaded.snapshot.target_kind,
        existed_before,
        current_exists,
        unchanged: false,
        modified_after_agent,
        is_binary: false,
        truncated,
        unified_diff: unified,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn restore_file_checkpoint_native(
    checkpoint_root: &Path,
    checkpoints: &CheckpointStoreNative,
    operations: &FileOperationRegistryNative,
    task_id: &str,
    checkpoint_id: &str,
    target: &AgentToolTargetNative,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    sandbox: Option<&Binding>,
    allow_conflict_overwrite: bool,
) -> Result<FileCheckpointRestoreResult, String> {
    let loaded = checkpoints.load(checkpoint_root, task_id, checkpoint_id)?;
    let (expected_post_write_sha, newer_ids) =
        path_chain_context(checkpoint_root, checkpoints, task_id, &loaded.snapshot)?;
    let result = restore_loaded_checkpoint_native(
        checkpoint_root,
        checkpoints,
        operations,
        task_id,
        &loaded,
        expected_post_write_sha.as_deref(),
        target,
        database,
        credentials,
        known_hosts_path,
        sandbox,
        allow_conflict_overwrite,
    )?;
    for newer_id in newer_ids {
        let _ = checkpoints.mark_restored(checkpoint_root, task_id, &newer_id);
    }
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
fn restore_loaded_checkpoint_native(
    checkpoint_root: &Path,
    checkpoints: &CheckpointStoreNative,
    operations: &FileOperationRegistryNative,
    task_id: &str,
    loaded: &LoadedCheckpointNative,
    expected_post_write_sha: Option<&str>,
    target: &AgentToolTargetNative,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    sandbox: Option<&Binding>,
    allow_conflict_overwrite: bool,
) -> Result<FileCheckpointRestoreResult, String> {
    let checkpoint_id = loaded.snapshot.checkpoint_id.as_str();
    let io_target = resolve_checkpoint_execution_target(loaded, target)?;
    let operation = operations.begin_with_policy(
        task_id,
        &format!("checkpoint-restore-{checkpoint_id}"),
        sandbox,
        CancellationToken::new(),
    )?;
    let (resolved_path, current_bytes, _) = read_write_destination(
        &io_target,
        &loaded.snapshot.target_path,
        database,
        credentials,
        known_hosts_path,
        &operation,
        MAX_TRANSFER_BYTES,
    )?;
    if current_bytes == loaded.original_bytes {
        let checkpoint = checkpoints.mark_restored(checkpoint_root, task_id, checkpoint_id)?;
        return Ok(FileCheckpointRestoreResult {
            checkpoint,
            action: "unchanged",
        });
    }
    let current_sha = current_bytes.as_deref().map(sha256_hex);
    let modified_after_agent =
        expected_post_write_sha.is_some_and(|expected| current_sha.as_deref() != Some(expected));
    if modified_after_agent && !allow_conflict_overwrite {
        return Err(format!(
            "CHECKPOINT_MANUAL_EDIT_CONFLICT: {} was modified after the Agent wrote it",
            loaded.snapshot.target_path
        ));
    }
    let action = match loaded.original_bytes.as_deref() {
        Some(original) => {
            write_target_file(
                &io_target,
                &resolved_path,
                original,
                current_sha.as_deref(),
                false,
                loaded.permissions,
                database,
                credentials,
                known_hosts_path,
                &operation,
            )?;
            #[cfg(unix)]
            if let (AgentToolTargetNative::Local { .. }, Some(mode)) =
                (&io_target, loaded.permissions)
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&resolved_path, fs::Permissions::from_mode(mode));
            }
            "restored"
        }
        None => match &io_target {
            AgentToolTargetNative::Local {
                cwd: Some(root), ..
            } => {
                let root = canonical_local_root(Path::new(root))?;
                let path = resolve_local_existing(&root, &loaded.snapshot.target_path, false)?;
                let meta = fs::symlink_metadata(&path)
                    .map_err(|error| format!("Failed to inspect local file: {error}"))?;
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err("Checkpoint rollback only removes regular files".into());
                }
                if let Some(expected) = current_sha.as_deref() {
                    let latest = fs::read(&path)
                        .map_err(|error| format!("Failed to re-verify local file: {error}"))?;
                    if sha256_hex(&latest) != expected {
                        return Err(format!(
                            "CHECKPOINT_MANUAL_EDIT_CONFLICT: {} changed during rollback",
                            loaded.snapshot.target_path
                        ));
                    }
                }
                move_local_file_to_trash(&path)
                    .map_err(|error| format!("Failed to move file to Trash: {error}"))?;
                "trashed"
            }
            AgentToolTargetNative::Remote {
                root_path: Some(root),
                ..
            } => {
                let connected =
                    operation.connect(&io_target, database, credentials, known_hosts_path)?;
                let sftp = connected.sftp();
                let root = resolve_remote_root(&sftp, root)?;
                let remote_file =
                    resolve_remote_path(&sftp, &root, &loaded.snapshot.target_path, false)?;
                let stat = sftp
                    .lstat(Path::new(&remote_file))
                    .map_err(|error| format!("Failed to inspect remote file: {error}"))?;
                if remote_kind(stat.perm) != "file" {
                    return Err("Checkpoint rollback only removes regular remote files".into());
                }
                if let Some(expected) = current_sha.as_deref() {
                    let (_, latest_bytes, _) = read_write_destination(
                        &io_target,
                        &loaded.snapshot.target_path,
                        database,
                        credentials,
                        known_hosts_path,
                        &operation,
                        MAX_TRANSFER_BYTES,
                    )?;
                    if latest_bytes.as_deref().map(sha256_hex).as_deref() != Some(expected) {
                        return Err(format!(
                            "CHECKPOINT_MANUAL_EDIT_CONFLICT: {} changed during rollback",
                            loaded.snapshot.target_path
                        ));
                    }
                }
                sftp.unlink(Path::new(&remote_file))
                    .map_err(|error| format!("Failed to remove remote file: {error}"))?;
                "removed"
            }
            _ => return Err("Checkpoint rollback requires a frozen local or remote target".into()),
        },
    };
    let checkpoint = checkpoints.mark_restored(checkpoint_root, task_id, checkpoint_id)?;
    Ok(FileCheckpointRestoreResult { checkpoint, action })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn restore_file_checkpoints_batch_native(
    checkpoint_root: &Path,
    checkpoints: &CheckpointStoreNative,
    operations: &FileOperationRegistryNative,
    task_id: &str,
    checkpoint_ids: &[String],
    target: &AgentToolTargetNative,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    sandbox: Option<&Binding>,
    allow_conflict_overwrite: bool,
) -> Result<FileCheckpointBatchRestoreResult, String> {
    if checkpoint_ids.is_empty() {
        return Ok(FileCheckpointBatchRestoreResult {
            restored: Vec::new(),
            conflicts: Vec::new(),
            failed: Vec::new(),
        });
    }
    // Group all selected checkpoints per distinct (target_kind, target_path) so
    // multi-edit files restore to the earliest baseline, validate conflict against
    // the latest post-write digest, and mark the entire chain restored.
    let mut grouped_by_path: std::collections::BTreeMap<
        (u8, String),
        Vec<(usize, LoadedCheckpointNative)>,
    > = std::collections::BTreeMap::new();
    let mut failed = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();
    for (input_index, checkpoint_id) in checkpoint_ids.iter().enumerate() {
        if !seen_ids.insert(checkpoint_id.clone()) {
            continue;
        }
        match checkpoints.load(checkpoint_root, task_id, checkpoint_id) {
            Ok(loaded) => {
                let kind_key = match loaded.snapshot.target_kind {
                    CheckpointTargetKindNative::Local => 0_u8,
                    CheckpointTargetKindNative::Remote => 1_u8,
                };
                let key = (kind_key, loaded.snapshot.target_path.clone());
                grouped_by_path
                    .entry(key)
                    .or_default()
                    .push((input_index, loaded));
            }
            Err(error) => failed.push(FileCheckpointBatchFailure {
                checkpoint_id: checkpoint_id.clone(),
                target_path: None,
                error,
            }),
        }
    }

    let mut restored = Vec::new();
    let mut conflicts = Vec::new();
    for (_, mut group) in grouped_by_path {
        group.sort_by(|(left_idx, left), (right_idx, right)| {
            compare_checkpoints_chronologically(
                &left.snapshot,
                *left_idx,
                &right.snapshot,
                *right_idx,
            )
        });
        let earliest = &group[0].1;
        let latest = &group[group.len() - 1].1;
        let checkpoint_id = earliest.snapshot.checkpoint_id.clone();
        let target_path = earliest.snapshot.target_path.clone();
        let (chain_post_write_sha, newer_chain_ids) =
            match path_chain_context(checkpoint_root, checkpoints, task_id, &earliest.snapshot) {
                Ok(context) => context,
                Err(error) => {
                    failed.push(FileCheckpointBatchFailure {
                        checkpoint_id,
                        target_path: Some(target_path),
                        error,
                    });
                    continue;
                }
            };
        let expected_post_write_sha = chain_post_write_sha
            .as_deref()
            .or(latest.snapshot.post_write_sha256.as_deref());
        match restore_loaded_checkpoint_native(
            checkpoint_root,
            checkpoints,
            operations,
            task_id,
            earliest,
            expected_post_write_sha,
            target,
            database,
            credentials,
            known_hosts_path,
            sandbox,
            allow_conflict_overwrite,
        ) {
            Ok(result) => {
                let mut marked = std::collections::HashSet::new();
                for (_, newer) in group.iter().skip(1) {
                    if marked.insert(newer.snapshot.checkpoint_id.clone()) {
                        let _ = checkpoints.mark_restored(
                            checkpoint_root,
                            task_id,
                            &newer.snapshot.checkpoint_id,
                        );
                    }
                }
                for newer_id in newer_chain_ids {
                    if marked.insert(newer_id.clone()) {
                        let _ = checkpoints.mark_restored(checkpoint_root, task_id, &newer_id);
                    }
                }
                restored.push(result);
            }
            Err(error) if error.starts_with("CHECKPOINT_MANUAL_EDIT_CONFLICT") => {
                conflicts.push(checkpoint_id);
            }
            Err(error) => failed.push(FileCheckpointBatchFailure {
                checkpoint_id,
                target_path: Some(target_path),
                error,
            }),
        }
    }
    Ok(FileCheckpointBatchRestoreResult {
        restored,
        conflicts,
        failed,
    })
}

#[derive(Debug, Clone)]
pub(crate) struct RewindCheckpointInspectionNative {
    pub(crate) file_changes: Vec<crate::agent_runtime::AgentRewindFileChange>,
    pub(crate) checkpoint_paths: HashMap<String, String>,
    pub(crate) active_checkpoint_ids: HashSet<String>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn inspect_rewind_file_changes_native(
    checkpoint_root: &Path,
    checkpoints: &CheckpointStoreNative,
    operations: &FileOperationRegistryNative,
    task_id: &str,
    checkpoint_ids: &[String],
    target: &AgentToolTargetNative,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    sandbox: Option<&Binding>,
    check_conflicts: bool,
) -> Result<RewindCheckpointInspectionNative, String> {
    if checkpoint_ids.is_empty() {
        return Ok(RewindCheckpointInspectionNative {
            file_changes: Vec::new(),
            checkpoint_paths: HashMap::new(),
            active_checkpoint_ids: HashSet::new(),
        });
    }
    let mut grouped_by_path: std::collections::BTreeMap<
        (u8, String),
        Vec<(usize, LoadedCheckpointNative)>,
    > = std::collections::BTreeMap::new();
    let mut checkpoint_paths = HashMap::new();
    let mut seen_ids = HashSet::new();
    for (input_index, checkpoint_id) in checkpoint_ids.iter().enumerate() {
        if !seen_ids.insert(checkpoint_id.clone()) {
            continue;
        }
        let Ok(loaded) = checkpoints.load(checkpoint_root, task_id, checkpoint_id) else {
            // Expired or pruned checkpoints cannot be rolled back; keep them out of file_changes.
            continue;
        };
        let kind_key = match loaded.snapshot.target_kind {
            CheckpointTargetKindNative::Local => 0_u8,
            CheckpointTargetKindNative::Remote => 1_u8,
        };
        checkpoint_paths.insert(
            loaded.snapshot.checkpoint_id.clone(),
            loaded.snapshot.target_path.clone(),
        );
        grouped_by_path
            .entry((kind_key, loaded.snapshot.target_path.clone()))
            .or_default()
            .push((input_index, loaded));
    }

    let mut file_changes = Vec::new();
    let mut active_checkpoint_ids = HashSet::new();
    for (_, mut group) in grouped_by_path {
        if group
            .iter()
            .all(|(_, item)| item.snapshot.restored_at_unix_ms.is_some())
        {
            continue;
        }
        group.sort_by(|(left_idx, left), (right_idx, right)| {
            compare_checkpoints_chronologically(
                &left.snapshot,
                *left_idx,
                &right.snapshot,
                *right_idx,
            )
        });
        for (_, item) in &group {
            if item.snapshot.restored_at_unix_ms.is_none() {
                active_checkpoint_ids.insert(item.snapshot.checkpoint_id.clone());
            }
        }
        let earliest = &group[0].1;
        let latest = &group[group.len() - 1].1;
        let expected_post_write_sha =
            path_chain_context(checkpoint_root, checkpoints, task_id, &earliest.snapshot)
                .ok()
                .and_then(|(sha, _)| sha)
                .or_else(|| latest.snapshot.post_write_sha256.clone());

        let has_conflict = if check_conflicts {
            if let Some(expected_sha) = expected_post_write_sha.as_deref() {
                match resolve_checkpoint_execution_target(earliest, target) {
                    Ok(io_target) => operations
                        .begin_with_policy(
                            task_id,
                            &format!(
                                "rewind-preview-{}-{}",
                                earliest.snapshot.checkpoint_id,
                                Uuid::new_v4().simple()
                            ),
                            sandbox,
                            CancellationToken::new(),
                        )
                        .and_then(|operation| {
                            read_write_destination(
                                &io_target,
                                &earliest.snapshot.target_path,
                                database,
                                credentials,
                                known_hosts_path,
                                &operation,
                                MAX_TRANSFER_BYTES,
                            )
                        })
                        .map(|(_, current_bytes, _)| {
                            let unchanged = current_bytes == earliest.original_bytes;
                            let current_sha = current_bytes.as_deref().map(sha256_hex);
                            !unchanged && current_sha.as_deref() != Some(expected_sha)
                        })
                        .unwrap_or(false),
                    Err(_) => false,
                }
            } else {
                false
            }
        } else {
            false
        };

        let target_kind = match earliest.snapshot.target_kind {
            CheckpointTargetKindNative::Local => "local",
            CheckpointTargetKindNative::Remote => "remote",
        };
        file_changes.push(crate::agent_runtime::AgentRewindFileChange {
            checkpoint_id: earliest.snapshot.checkpoint_id.clone(),
            target_kind: target_kind.to_string(),
            target_id: earliest.snapshot.target_id.clone(),
            target_path: earliest.snapshot.target_path.clone(),
            original_exists: earliest.snapshot.original_sha256.is_some(),
            has_conflict,
            edit_count: group.len() as u32,
        });
    }
    Ok(RewindCheckpointInspectionNative {
        file_changes,
        checkpoint_paths,
        active_checkpoint_ids,
    })
}

fn discard_checkpoint_on_error(
    context: &FileExecutionContextNative<'_>,
    checkpoint: Option<&AgentFileCheckpointNative>,
) {
    if let Some(cp) = checkpoint {
        if let Err(error) =
            context
                .checkpoints
                .remove(context.checkpoint_root, context.task_id, &cp.checkpoint_id)
        {
            log::warn!(
                "Failed to clean up checkpoint {} after write failure: {error}",
                cp.checkpoint_id
            );
        }
    }
}

fn checkpoint_target_file(
    context: &FileExecutionContextNative<'_>,
    path: &str,
    original: Option<&[u8]>,
    metadata: CheckpointOriginalMetadataNative,
) -> Result<Option<AgentFileCheckpointNative>, String> {
    if super::checkpoint::is_scratch_target_id(context.call.target.target_id()) {
        return Ok(None);
    }
    let kind = match context.call.target {
        AgentToolTargetNative::Local { .. } => CheckpointTargetKindNative::Local,
        AgentToolTargetNative::Remote { .. } => CheckpointTargetKindNative::Remote,
        _ => return Err("File checkpoint requires a host target".into()),
    };
    checkpoint_target_file_with_kind(context, path, original, metadata, kind).map(Some)
}

fn checkpoint_target_file_with_kind(
    context: &FileExecutionContextNative<'_>,
    path: &str,
    original: Option<&[u8]>,
    mut metadata: CheckpointOriginalMetadataNative,
    kind: CheckpointTargetKindNative,
) -> Result<AgentFileCheckpointNative, String> {
    metadata.target_scope = checkpoint_target_scope(&context.call.target);
    context.checkpoints.create(
        context.checkpoint_root,
        context.task_id,
        context.call.target.target_id(),
        kind,
        path,
        original,
        metadata,
    )
}

fn read_write_destination(
    target: &AgentToolTargetNative,
    requested_path: &str,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    operation: &FileOperationGuardNative,
    limit: u64,
) -> Result<(String, Option<Vec<u8>>, CheckpointOriginalMetadataNative), String> {
    match target {
        AgentToolTargetNative::Local {
            cwd: Some(root), ..
        } => {
            let root = canonical_local_root(Path::new(root))?;
            let path = resolve_local_destination_with_options(&root, requested_path, true)?;
            let before = read_local_optional(&path, limit, operation)?;
            let metadata = local_metadata(&path)?;
            Ok((path.to_string_lossy().to_string(), before, metadata))
        }
        AgentToolTargetNative::Remote {
            root_path: Some(root),
            ..
        } => {
            let connected = operation.connect(target, database, credentials, known_hosts_path)?;
            let sftp = connected.sftp();
            let root = resolve_remote_root(&sftp, root)?;
            let (path, exists) =
                resolve_remote_path_with_options(&sftp, &root, requested_path, true, true)?;
            if !exists {
                return Ok((path, None, CheckpointOriginalMetadataNative::default()));
            }
            let metadata = match sftp.lstat(Path::new(&path)) {
                Ok(stat) => CheckpointOriginalMetadataNative {
                    permissions: stat.perm,
                    modified_unix_ms: stat.mtime.map(|value| value.saturating_mul(1_000)),
                    target_scope: None,
                },
                Err(error) if is_sftp_missing(&error) => {
                    CheckpointOriginalMetadataNative::default()
                }
                Err(error) => return Err(format!("Failed to inspect remote file: {error}")),
            };
            let before = read_remote_optional(&sftp, &path, limit, operation)?;
            Ok((path, before, metadata))
        }
        AgentToolTargetNative::Local { cwd: None, .. } => {
            Err("Local file tools require a frozen cwd root".into())
        }
        AgentToolTargetNative::Remote {
            root_path: None, ..
        } => Err("Remote file tools require a frozen rootPath".into()),
        _ => Err("File tool requires a local or remote target".into()),
    }
}

fn read_target_file(
    target: &AgentToolTargetNative,
    requested_path: &str,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    operation: &FileOperationGuardNative,
    limit: u64,
) -> Result<(String, Vec<u8>, CheckpointOriginalMetadataNative), String> {
    match target {
        AgentToolTargetNative::Local {
            cwd: Some(root), ..
        } => {
            let root = canonical_local_root(Path::new(root))?;
            let path = resolve_local_existing(&root, requested_path, false)?;
            use super::scoped_read::{LocalScopedReader, ScopeReadError};
            let reader = LocalScopedReader::open(root.to_str().ok_or("Invalid local root")?)
                .map_err(|error| format!("Native scoped root: {error}"))?;
            let relative = path
                .strip_prefix(&root)
                .map_err(|_| "File escaped native root")?
                .to_str()
                .ok_or("Invalid local path")?
                .replace('\\', "/");
            let bytes = reader
                .read_checked(&relative, limit as usize, || {
                    operation
                        .ensure_active()
                        .map_err(|_| ScopeReadError::Cancelled)
                })
                .map_err(|error| format!("Native scoped read: {error}"))?;
            Ok((
                path.to_string_lossy().to_string(),
                bytes,
                local_metadata(&path).unwrap_or_default(),
            ))
        }
        AgentToolTargetNative::Remote {
            root_path: Some(root),
            ..
        } => {
            let connected = operation.connect(target, database, credentials, known_hosts_path)?;
            let sftp = connected.sftp();
            let root = resolve_remote_root(&sftp, root)?;
            let path = resolve_remote_path(&sftp, &root, requested_path, false)?;
            let stat = sftp
                .lstat(Path::new(&path))
                .map_err(|error| format!("Failed to inspect remote file: {error}"))?;
            let bytes = read_remote_bounded(&sftp, &path, limit, operation)?;
            Ok((
                path,
                bytes,
                CheckpointOriginalMetadataNative {
                    permissions: stat.perm,
                    modified_unix_ms: stat.mtime.map(|value| value.saturating_mul(1_000)),
                    target_scope: None,
                },
            ))
        }
        AgentToolTargetNative::Local { cwd: None, .. } => {
            Err("Local file tools require a frozen cwd root".into())
        }
        AgentToolTargetNative::Remote {
            root_path: None, ..
        } => Err("Remote file tools require a frozen rootPath".into()),
        _ => Err("File tool requires a local or remote target".into()),
    }
}

#[allow(clippy::too_many_arguments)]
fn write_target_file(
    target: &AgentToolTargetNative,
    requested_path: &str,
    content: &[u8],
    expected_before: Option<&str>,
    create_missing_parents: bool,
    override_permissions: Option<u32>,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    operation: &FileOperationGuardNative,
) -> Result<(), String> {
    match target {
        AgentToolTargetNative::Local {
            cwd: Some(root), ..
        } => {
            let root = canonical_local_root(Path::new(root))?;
            let allow_create_parents = create_missing_parents && expected_before.is_none();
            let path = resolve_local_destination_with_options(
                &root,
                requested_path,
                allow_create_parents,
            )?;
            write_local_atomic_with_options(
                &root,
                &path,
                content,
                expected_before,
                allow_create_parents,
                operation,
            )
        }
        AgentToolTargetNative::Remote {
            root_path: Some(root),
            ..
        } => {
            let connected = operation.connect(target, database, credentials, known_hosts_path)?;
            let sftp = connected.sftp();
            let root = resolve_remote_root(&sftp, root)?;
            let allow_create_parents = create_missing_parents && expected_before.is_none();
            let (path, _) = resolve_remote_path_with_options(
                &sftp,
                &root,
                requested_path,
                true,
                allow_create_parents,
            )?;
            write_remote_atomic(
                &sftp,
                &root,
                &path,
                content,
                expected_before,
                allow_create_parents,
                override_permissions,
                operation,
            )
        }
        _ => Err("File write requires a path-scoped host target".into()),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DirectoryEntryNative {
    name: String,
    path: String,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    byte_length: Option<u64>,
    sensitive: bool,
}

fn list_target_directory(
    target: &AgentToolTargetNative,
    requested_path: &str,
    include_hidden: bool,
    managed_root: Option<&Path>,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    operation: &FileOperationGuardNative,
) -> Result<(String, Vec<DirectoryEntryNative>), String> {
    operation.ensure_active()?;
    match target {
        AgentToolTargetNative::Local {
            cwd: Some(root), ..
        } => {
            let root = canonical_local_root(Path::new(root))?;
            let path = resolve_local_existing(&root, requested_path, true)?;
            let mut entries = Vec::new();
            for entry in fs::read_dir(&path)
                .map_err(|error| format!("Failed to list local directory: {error}"))?
            {
                operation.ensure_active()?;
                let entry =
                    entry.map_err(|error| format!("Failed to inspect local entry: {error}"))?;
                let name = entry.file_name().to_string_lossy().to_string();
                if !include_hidden && name.starts_with('.') {
                    continue;
                }
                let entry_path = entry.path();
                let metadata = fs::symlink_metadata(&entry_path)
                    .map_err(|error| format!("Failed to inspect local entry: {error}"))?;
                entries.push(DirectoryEntryNative {
                    name,
                    path: entry_path.to_string_lossy().to_string(),
                    kind: file_kind(metadata.file_type()),
                    byte_length: metadata.is_file().then_some(metadata.len()),
                    sensitive: path_is_sensitive_in_root(
                        &entry_path.to_string_lossy(),
                        managed_root,
                    ),
                });
            }
            Ok((path.to_string_lossy().to_string(), entries))
        }
        AgentToolTargetNative::Remote {
            root_path: Some(root),
            ..
        } => {
            let connected = operation.connect(target, database, credentials, known_hosts_path)?;
            let sftp = connected.sftp();
            let root = resolve_remote_root(&sftp, root)?;
            let path = resolve_remote_path(&sftp, &root, requested_path, false)?;
            let stat = sftp
                .lstat(Path::new(&path))
                .map_err(|error| format!("Failed to inspect remote directory: {error}"))?;
            if remote_kind(stat.perm) != "directory" {
                return Err("Remote list path is not a directory".into());
            }
            let mut entries = Vec::new();
            for (entry_path, stat) in sftp
                .readdir(Path::new(&path))
                .map_err(|error| format!("Failed to list remote directory: {error}"))?
            {
                operation.ensure_active()?;
                let name = entry_path
                    .file_name()
                    .map(|value| value.to_string_lossy().to_string())
                    .unwrap_or_default();
                if name.is_empty()
                    || name == "."
                    || name == ".."
                    || (!include_hidden && name.starts_with('.'))
                {
                    continue;
                }
                let path = slash_path(&entry_path);
                let kind = remote_kind(stat.perm);
                entries.push(DirectoryEntryNative {
                    name,
                    path: path.clone(),
                    kind,
                    byte_length: (kind == "file").then_some(stat.size.unwrap_or(0)),
                    sensitive: path_is_sensitive(&path),
                });
            }
            Ok((path, entries))
        }
        _ => Err("list_directory requires a path-scoped host target".into()),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchMatchNative {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    column: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty", rename = "beforeLines")]
    before_lines: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty", rename = "afterLines")]
    after_lines: Vec<String>,
    sensitive: bool,
}

const MAX_SEARCH_REGEX_BYTES: usize = 256 * 1024;

fn compile_search_regex(
    arguments: &SearchTextArgumentsNative,
) -> Result<Option<regex::Regex>, String> {
    if !arguments.regex.unwrap_or(false) {
        return Ok(None);
    }
    let compiled = regex::RegexBuilder::new(&arguments.query)
        .case_insensitive(!arguments.case_sensitive.unwrap_or(false))
        .size_limit(MAX_SEARCH_REGEX_BYTES)
        .dfa_size_limit(MAX_SEARCH_REGEX_BYTES)
        .build()
        .map_err(|error| format!("Invalid search_text regex: {error}"))?;
    Ok(Some(compiled))
}

fn search_target(
    target: &AgentToolTargetNative,
    arguments: &SearchTextArgumentsNative,
    managed_root: Option<&Path>,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    operation: &FileOperationGuardNative,
) -> Result<(String, Vec<SearchMatchNative>, bool), String> {
    let compiled_regex = compile_search_regex(arguments)?;
    match target {
        AgentToolTargetNative::Local {
            cwd: Some(root), ..
        } => {
            let root = canonical_local_root(Path::new(root))?;
            let search_root = resolve_local_search_path(&root, &arguments.path)?;
            let mut files = Vec::new();
            if search_root.is_file() {
                files.push(search_root.clone());
            } else {
                collect_local_files(&search_root, &mut files, operation)?;
            }
            let mut matches = Vec::new();
            let mut bytes_read = 0_u64;
            let mut bounds_hit = files.len() >= MAX_SEARCH_FILES;
            for file in files.into_iter().take(MAX_SEARCH_FILES) {
                operation.ensure_active()?;
                if !matches_globs(&file.to_string_lossy(), &arguments.globs) {
                    continue;
                }
                let display = file.to_string_lossy().to_string();
                let file_name = file
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or_default();
                let name_matched = match &compiled_regex {
                    Some(re) => re.is_match(file_name),
                    None => contains_query(
                        file_name,
                        &arguments.query,
                        arguments.case_sensitive.unwrap_or(false),
                    ),
                };
                if matches!(
                    arguments.mode,
                    SearchModeNative::FileName | SearchModeNative::Both
                ) && name_matched
                {
                    matches.push(SearchMatchNative {
                        path: display.clone(),
                        line: None,
                        column: None,
                        preview: None,
                        before_lines: Vec::new(),
                        after_lines: Vec::new(),
                        sensitive: path_is_sensitive_in_root(&display, managed_root),
                    });
                }
                if matches!(
                    arguments.mode,
                    SearchModeNative::Content | SearchModeNative::Both
                ) {
                    let metadata = fs::metadata(&file)
                        .map_err(|error| format!("Failed to inspect search file: {error}"))?;
                    if bytes_read.saturating_add(metadata.len()) > MAX_SEARCH_BYTES {
                        bounds_hit = true;
                        break;
                    }
                    bytes_read = bytes_read.saturating_add(metadata.len());
                    let bytes =
                        read_local_bounded(&file, metadata.len().min(MAX_FILE_BYTES), operation)?;
                    append_content_matches(
                        &display,
                        &bytes,
                        arguments,
                        compiled_regex.as_ref(),
                        managed_root,
                        &mut matches,
                    );
                }
            }
            Ok((
                search_root.to_string_lossy().to_string(),
                matches,
                bounds_hit,
            ))
        }
        AgentToolTargetNative::Remote {
            root_path: Some(root),
            ..
        } => {
            if matches!(arguments.mode, SearchModeNative::Content) {
                if let Some(fast_result) = try_remote_helper_search(
                    target,
                    root,
                    arguments,
                    database,
                    credentials,
                    known_hosts_path,
                    operation,
                ) {
                    return Ok(fast_result);
                }
            }
            let connected = operation.connect(target, database, credentials, known_hosts_path)?;
            connected.set_host_timeout_ms(60_000);
            let sftp = connected.sftp();
            let root = resolve_remote_root(&sftp, root)?;
            let search_root = resolve_remote_path(&sftp, &root, &arguments.path, false)?;
            let mut files = Vec::new();
            let stat = sftp
                .lstat(Path::new(&search_root))
                .map_err(|error| format!("Failed to inspect remote search path: {error}"))?;
            match remote_kind(stat.perm) {
                "file" => files.push((search_root.clone(), stat.size.unwrap_or(0))),
                "directory" => collect_remote_files(&sftp, &search_root, &mut files, operation)?,
                "symlink" => return Err("Remote symlink traversal is denied".into()),
                _ => return Err("search_text path must be a regular file or directory".into()),
            }
            let mut matches = Vec::new();
            let mut bytes_read = 0_u64;
            let mut bounds_hit = files.len() >= MAX_SEARCH_FILES;
            for (file, size) in files.into_iter().take(MAX_SEARCH_FILES) {
                operation.ensure_active()?;
                if !matches_globs(&file, &arguments.globs) {
                    continue;
                }
                let file_name = file.rsplit('/').next().unwrap_or_default();
                let name_matched = match &compiled_regex {
                    Some(re) => re.is_match(file_name),
                    None => contains_query(
                        file_name,
                        &arguments.query,
                        arguments.case_sensitive.unwrap_or(false),
                    ),
                };
                if matches!(
                    arguments.mode,
                    SearchModeNative::FileName | SearchModeNative::Both
                ) && name_matched
                {
                    matches.push(SearchMatchNative {
                        path: file.clone(),
                        line: None,
                        column: None,
                        preview: None,
                        before_lines: Vec::new(),
                        after_lines: Vec::new(),
                        sensitive: path_is_sensitive(&file),
                    });
                }
                if matches!(
                    arguments.mode,
                    SearchModeNative::Content | SearchModeNative::Both
                ) {
                    if size > MAX_FILE_BYTES {
                        bounds_hit = true;
                        continue;
                    }
                    let remaining = MAX_SEARCH_BYTES.saturating_sub(bytes_read);
                    if size > remaining {
                        bounds_hit = true;
                        break;
                    }
                    let read_limit = remaining.min(MAX_FILE_BYTES);
                    let bytes = read_remote_open_bounded(&sftp, &file, read_limit, operation)?;
                    bytes_read = bytes_read.saturating_add(bytes.len() as u64);
                    append_content_matches(
                        &file,
                        &bytes,
                        arguments,
                        compiled_regex.as_ref(),
                        None,
                        &mut matches,
                    );
                }
            }
            Ok((search_root, matches, bounds_hit))
        }
        _ => Err("search_text requires a path-scoped host target".into()),
    }
}

fn try_remote_helper_search(
    target: &AgentToolTargetNative,
    root: &str,
    arguments: &SearchTextArgumentsNative,
    database: &Database,
    credentials: &CredentialManager,
    known_hosts_path: &Path,
    operation: &FileOperationGuardNative,
) -> Option<(String, Vec<SearchMatchNative>, bool)> {
    operation.ensure_active().ok()?;
    // Never bypass Bubblewrap sandbox boundaries when a sandbox binding is configured.
    if operation.sandbox.is_some()
        || crate::remote_sandbox::binding_for_target(target, database, known_hosts_path)
            .ok()?
            .is_some()
    {
        return None;
    }
    let connection = connection_for_remote_target(target, database, credentials).ok()?;
    if connection.remote_helper_mode != crate::models::RemoteHelperMode::Enabled {
        return None;
    }
    let clean_root = root.trim_end_matches('/');
    let search_root = if arguments.path.trim().is_empty() || arguments.path == "." {
        if clean_root.is_empty() {
            "/".to_string()
        } else {
            clean_root.to_string()
        }
    } else if arguments.path.starts_with('/') {
        if !remote_path_within(root, &arguments.path) {
            return None;
        }
        arguments.path.clone()
    } else {
        if arguments.path.split('/').any(|seg| seg == "..") {
            return None;
        }
        format!("{clean_root}/{}", arguments.path.trim_start_matches("./"))
    };
    let client = crate::remote_helper::RemoteHelperManager::global()
        .ensure_connected(&connection, known_hosts_path, None, false)
        .ok()?;
    let max_matches = usize::from(arguments.max_results.unwrap_or(100)).clamp(1, 500);
    let context_lines = usize::from(arguments.context_lines.unwrap_or(0)).min(10);
    let helper_res = client
        .search_text(
            &search_root,
            &arguments.query,
            arguments.regex.unwrap_or(false),
            arguments.case_sensitive.unwrap_or(false),
            context_lines,
            max_matches,
            false,
        )
        .ok()?;

    let mut matches = Vec::with_capacity(helper_res.matches.len());
    for item in helper_res.matches {
        if !remote_path_within(root, &item.path) || !matches_globs(&item.path, &arguments.globs) {
            continue;
        }
        let sensitive = path_is_sensitive(&item.path);
        matches.push(SearchMatchNative {
            path: item.path,
            line: u64::try_from(item.line).ok(),
            column: u64::try_from(item.column).ok(),
            preview: if sensitive { None } else { Some(item.text) },
            before_lines: if sensitive {
                Vec::new()
            } else {
                item.context_before
            },
            after_lines: if sensitive {
                Vec::new()
            } else {
                item.context_after
            },
            sensitive,
        });
    }
    Some((search_root, matches, helper_res.truncated))
}

fn append_content_matches(
    path: &str,
    bytes: &[u8],
    arguments: &SearchTextArgumentsNative,
    compiled_regex: Option<&regex::Regex>,
    managed_root: Option<&Path>,
    matches: &mut Vec<SearchMatchNative>,
) {
    if detect_binary(bytes) {
        return;
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return;
    };
    let case_sensitive = arguments.case_sensitive.unwrap_or(false);
    let lowered_query =
        (compiled_regex.is_none() && !case_sensitive).then(|| arguments.query.to_lowercase());
    let sensitive = path_is_sensitive_in_root(path, managed_root);
    let context = usize::from(arguments.context_lines.unwrap_or(0).min(5));
    let lines: Vec<&str> = text.lines().collect();
    for (index, line) in lines.iter().enumerate() {
        let column = if let Some(re) = compiled_regex {
            re.find(line).map(|matched| matched.start())
        } else if case_sensitive {
            line.find(&arguments.query)
        } else {
            line.to_lowercase()
                .find(lowered_query.as_deref().unwrap_or_default())
        };
        let Some(column) = column else {
            continue;
        };
        let preview = truncate_utf8(line, MAX_SEARCH_LINE_BYTES);
        let before_lines = if context > 0 {
            let start = index.saturating_sub(context);
            lines[start..index]
                .iter()
                .map(|item| truncate_utf8(item, MAX_SEARCH_LINE_BYTES))
                .collect()
        } else {
            Vec::new()
        };
        let after_lines = if context > 0 {
            let end = (index + 1 + context).min(lines.len());
            lines[index + 1..end]
                .iter()
                .map(|item| truncate_utf8(item, MAX_SEARCH_LINE_BYTES))
                .collect()
        } else {
            Vec::new()
        };
        matches.push(SearchMatchNative {
            path: path.to_string(),
            line: Some(index as u64 + 1),
            column: Some(column as u64 + 1),
            preview: Some(preview),
            before_lines,
            after_lines,
            sensitive,
        });
    }
}

fn count_newlines(text: &str) -> u64 {
    text.bytes().filter(|byte| *byte == b'\n').count() as u64
}

fn count_text_lines(text: &str) -> u64 {
    if text.is_empty() {
        return 0;
    }
    let newlines = count_newlines(text);
    if text.ends_with('\n') {
        newlines
    } else {
        newlines + 1
    }
}

fn format_slice_with_line_numbers(slice: &str, start_line: u64) -> String {
    if slice.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(slice.len() + 64);
    for (line_no, chunk) in (start_line..).zip(slice.split_inclusive('\n')) {
        let content = chunk.strip_suffix('\n').unwrap_or(chunk);
        let content = content.strip_suffix('\r').unwrap_or(content);
        out.push_str(&format!("{line_no}| {content}"));
        if chunk.ends_with('\n') {
            out.push('\n');
        }
    }
    out
}

fn slice_utf8_lines(
    text: &str,
    start_line: u64,
    end_line: u64,
    max_bytes: usize,
    include_numbers: bool,
) -> Result<(String, usize, usize, u64, bool), String> {
    let mut current_line = 1u64;
    let mut byte_cursor = 0usize;
    let mut slice_start = 0usize;
    let mut slice_end = 0usize;
    let mut actual_end_line = start_line.saturating_sub(1);
    let mut hit_byte_limit = false;
    let mut out = String::new();

    for chunk in text.split_inclusive('\n') {
        let chunk_start = byte_cursor;
        byte_cursor += chunk.len();
        if current_line < start_line {
            current_line += 1;
            continue;
        }
        if current_line > end_line {
            break;
        }
        let line_piece = if include_numbers {
            let trimmed = chunk
                .strip_suffix('\n')
                .unwrap_or(chunk)
                .strip_suffix('\r')
                .unwrap_or(chunk.strip_suffix('\n').unwrap_or(chunk));
            if chunk.ends_with('\n') {
                format!("{current_line}| {trimmed}\n")
            } else {
                format!("{current_line}| {trimmed}")
            }
        } else {
            chunk.to_string()
        };
        if !out.is_empty() && out.len().saturating_add(line_piece.len()) > max_bytes {
            hit_byte_limit = true;
            break;
        }
        if out.is_empty() {
            slice_start = chunk_start;
            if line_piece.len() > max_bytes {
                let bounded = truncate_utf8(&line_piece, max_bytes);
                if bounded.is_empty() {
                    return Err(
                        "read_file maxBytes is too small for the requested line; increase maxBytes"
                            .into(),
                    );
                }
                out.push_str(&bounded);
                slice_end = chunk_start + chunk.len().min(max_bytes);
                actual_end_line = current_line;
                hit_byte_limit = true;
                break;
            }
        }
        out.push_str(&line_piece);
        slice_end = byte_cursor;
        actual_end_line = current_line;
        current_line += 1;
    }

    Ok((out, slice_start, slice_end, actual_end_line, hit_byte_limit))
}

fn check_structured_syntax_warning(path: &str, bytes: &[u8]) -> Option<String> {
    const MAX_SYNTAX_CHECK_BYTES: usize = 512 * 1024;
    const MAX_WARNING_BYTES: usize = 256;
    if bytes.is_empty() || bytes.len() > MAX_SYNTAX_CHECK_BYTES {
        return None;
    }
    let ext = Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())?;
    let raw_error = match ext.as_str() {
        "json" => serde_json::from_slice::<Value>(bytes)
            .err()
            .map(|error| format!("invalid JSON: {error}")),
        "yaml" | "yml" => serde_yaml::from_slice::<serde_yaml::Value>(bytes)
            .err()
            .map(|error| format!("invalid YAML: {error}")),
        _ => None,
    }?;
    let redacted = crate::redaction::redact_sensitive_text(&raw_error);
    Some(truncate_utf8(&redacted, MAX_WARNING_BYTES))
}

fn find_near_match_hint(content: &str, needle: &str) -> Option<String> {
    const MAX_HINT_BYTES: usize = 2048;
    const MAX_HINT_LINES: usize = 8;

    let needle_lines: Vec<&str> = needle
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if needle_lines.is_empty() {
        return None;
    }
    let file_lines: Vec<&str> = content.lines().collect();
    if file_lines.is_empty() {
        return None;
    }
    let anchor = needle_lines[0];
    if needle_lines.len() == 1 && anchor.len() < 4 {
        return None;
    }
    let mut best_index: Option<usize> = None;
    let mut best_score: usize = 0;

    for (idx, line) in file_lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let anchor_match = trimmed == anchor
            || (anchor.len() >= 6 && (trimmed.contains(anchor) || anchor.contains(trimmed)));
        if !anchor_match {
            continue;
        }
        let mut score = if trimmed == anchor { 2 } else { 1 };
        let window_end = (idx + needle_lines.len() + 2).min(file_lines.len());
        for candidate in needle_lines.iter().skip(1) {
            if file_lines[idx + 1..window_end]
                .iter()
                .any(|fline| fline.trim() == *candidate)
            {
                score += 2;
            }
        }
        if score > best_score {
            best_score = score;
            best_index = Some(idx);
        }
    }

    let match_idx = best_index?;
    let start = match_idx.saturating_sub(1);
    let end = (start + MAX_HINT_LINES).min(file_lines.len());
    let mut snippet = String::new();
    for (offset, line) in file_lines[start..end].iter().enumerate() {
        let line_no = start + offset + 1;
        let formatted = format!("{line_no}| {line}\n");
        if snippet.len() + formatted.len() > MAX_HINT_BYTES {
            break;
        }
        snippet.push_str(&formatted);
    }
    let redacted = crate::redaction::redact_sensitive_text(snippet.trim_end());
    if redacted.is_empty() {
        None
    } else {
        Some(truncate_utf8(&redacted, MAX_HINT_BYTES))
    }
}

fn collect_local_files(
    root: &Path,
    files: &mut Vec<PathBuf>,
    operation: &FileOperationGuardNative,
) -> Result<(), String> {
    if files.len() >= MAX_SEARCH_FILES {
        return Ok(());
    }
    for entry in fs::read_dir(root)
        .map_err(|error| format!("Failed to traverse local search root: {error}"))?
    {
        operation.ensure_active()?;
        let entry = entry.map_err(|error| format!("Failed to inspect search entry: {error}"))?;
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)
            .map_err(|error| format!("Failed to inspect search entry: {error}"))?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        if metadata.is_dir() {
            collect_local_files(&path, files, operation)?;
        } else if metadata.is_file() {
            files.push(path);
        }
        if files.len() >= MAX_SEARCH_FILES {
            break;
        }
    }
    Ok(())
}

fn collect_remote_files(
    sftp: &AgentSftp<'_>,
    root: &str,
    files: &mut Vec<(String, u64)>,
    operation: &FileOperationGuardNative,
) -> Result<(), String> {
    if files.len() >= MAX_SEARCH_FILES {
        return Ok(());
    }
    for (path, stat) in sftp
        .readdir(Path::new(root))
        .map_err(|error| format!("Failed to traverse remote search root: {error}"))?
    {
        operation.ensure_active()?;
        let display = slash_path(&path);
        let kind = remote_kind(stat.perm);
        if kind == "symlink" {
            continue;
        }
        if kind == "directory" {
            collect_remote_files(sftp, &display, files, operation)?;
        } else if kind == "file" {
            files.push((display, stat.size.unwrap_or(0)));
        }
        if files.len() >= MAX_SEARCH_FILES {
            break;
        }
    }
    Ok(())
}

fn canonical_local_root(root: &Path) -> Result<PathBuf, String> {
    use super::scoped_read::{LocalScopedReader, ScopedReader};
    let reader =
        LocalScopedReader::open(root.to_str().ok_or("Invalid local root")?).map_err(|error| {
            format!("AGENT_UNSAFE_FILE_ROOT: local file root must be a real directory without symlink ancestors: {error}")
        })?;
    // Compare roots and resolved children in the same representation, including
    // the verbatim path prefix returned by canonicalize on Windows.
    fs::canonicalize(reader.root())
        .map_err(|error| format!("failed to canonicalize local root: {error}"))
}

fn resolve_local_existing(
    root: &Path,
    requested: &str,
    directory: bool,
) -> Result<PathBuf, String> {
    let canonical = resolve_local_search_path(root, requested)?;
    let metadata = fs::symlink_metadata(&canonical)
        .map_err(|error| format!("Failed to inspect scoped path: {error}"))?;
    if directory && !metadata.is_dir() {
        return Err("Local path must be a directory; received a regular file".into());
    }
    if !directory && !metadata.is_file() {
        return Err("Local path must be a regular file; received a directory".into());
    }
    Ok(canonical)
}

fn virtual_root_hint_error(root: &Path, requested: &str) -> Option<String> {
    if requested == "/" {
        return Some(
            "Local path escapes the frozen root: '/' is the OS root, not the workspace root. Pass '.' to reference the workspace root."
                .into(),
        );
    }
    let stripped = requested.strip_prefix('/')?;
    if stripped.is_empty()
        || Path::new(stripped)
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return None;
    }
    if Path::new(requested).starts_with(root) {
        return None;
    }
    if fs::symlink_metadata(root.join(stripped)).is_ok() {
        return Some(format!(
            "Local path escapes the frozen root: '{requested}' is an OS root path. Pass the relative workspace path '{stripped}' instead."
        ));
    }
    None
}

fn local_escape_error(root: &Path, requested: &str) -> String {
    virtual_root_hint_error(root, requested)
        .unwrap_or_else(|| "Local path escapes the frozen root".into())
}

fn resolve_local_search_path(root: &Path, requested: &str) -> Result<PathBuf, String> {
    let candidate = local_candidate(root, requested)?;
    if Path::new(requested).is_absolute() {
        ensure_absolute_no_symlink(&candidate)
            .map_err(|error| virtual_root_hint_error(root, requested).unwrap_or(error))?;
    } else {
        ensure_no_local_symlink(root, &candidate, false)
            .map_err(|error| virtual_root_hint_error(root, requested).unwrap_or(error))?;
    }
    let canonical = fs::canonicalize(&candidate).map_err(|error| {
        virtual_root_hint_error(root, requested)
            .unwrap_or_else(|| format!("Failed to canonicalize scoped path: {error}"))
    })?;
    if !canonical.starts_with(root) {
        return Err(local_escape_error(root, requested));
    }
    let metadata = fs::symlink_metadata(&canonical)
        .map_err(|error| format!("Failed to inspect scoped path: {error}"))?;
    if metadata.file_type().is_symlink() {
        return Err("Local symlink traversal is denied".into());
    }
    if !metadata.is_dir() && !metadata.is_file() {
        return Err("Local path must be a regular file or directory".into());
    }
    Ok(canonical)
}

fn resolve_local_destination(root: &Path, requested: &str) -> Result<PathBuf, String> {
    resolve_local_destination_with_options(root, requested, false)
}

fn resolve_local_destination_with_options(
    root: &Path,
    requested: &str,
    allow_missing_parents: bool,
) -> Result<PathBuf, String> {
    let candidate = local_candidate(root, requested)?;
    let parent = candidate
        .parent()
        .ok_or_else(|| "Local destination has no parent".to_string())?;
    let resolved_parent = if allow_missing_parents {
        resolve_local_parent_allow_missing(root, parent, Path::new(requested).is_absolute())?
    } else {
        if Path::new(requested).is_absolute() {
            ensure_absolute_no_symlink(parent)?;
        } else {
            ensure_no_local_symlink(root, parent, false)?;
        }
        let canonical_parent = fs::canonicalize(parent)
            .map_err(|error| format!("Failed to canonicalize destination parent: {error}"))?;
        if !canonical_parent.starts_with(root) {
            return Err("Local destination escapes the frozen root".into());
        }
        canonical_parent
    };
    let name = candidate
        .file_name()
        .ok_or_else(|| "Local destination has no file name".to_string())?;
    let destination = resolved_parent.join(name);
    if let Ok(metadata) = fs::symlink_metadata(&destination) {
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("Local destination is not a regular file".into());
        }
    }
    Ok(destination)
}

fn resolve_local_parent_allow_missing(
    root: &Path,
    parent: &Path,
    requested_absolute: bool,
) -> Result<PathBuf, String> {
    let mut deepest_existing = PathBuf::new();
    let mut missing_tail = Vec::new();
    if requested_absolute {
        let mut current = PathBuf::new();
        let mut root_seen = false;
        let mut missing_started = false;
        for component in parent.components() {
            if missing_started {
                match component {
                    Component::Normal(part) => missing_tail.push(part.to_os_string()),
                    Component::CurDir => {}
                    _ => return Err("Local path traversal is denied".into()),
                }
                continue;
            }
            if matches!(component, Component::CurDir) {
                continue;
            }
            current.push(component.as_os_str());
            if matches!(component, Component::RootDir) {
                root_seen = true;
            }
            if !root_seen {
                continue;
            }
            match fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err("Local symlink traversal is denied".into());
                }
                Ok(metadata) if !metadata.is_dir() => {
                    return Err("Local destination parent is not a directory".into());
                }
                Ok(_) => {
                    deepest_existing = current.clone();
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    match component {
                        Component::Normal(part) => missing_tail.push(part.to_os_string()),
                        _ => return Err("Local path traversal is denied".into()),
                    }
                    missing_started = true;
                }
                Err(error) => {
                    return Err(format!("Failed to revalidate absolute local path: {error}"))
                }
            }
        }
        if deepest_existing.as_os_str().is_empty() {
            return Err("Local destination escapes the frozen root".into());
        }
    } else {
        if !parent.starts_with(root) {
            return Err("Local destination escapes the frozen root".into());
        }
        let relative = parent
            .strip_prefix(root)
            .map_err(|_| "Local destination escapes the frozen root".to_string())?;
        deepest_existing = root.to_path_buf();
        let mut current = root.to_path_buf();
        let mut missing_started = false;
        for component in relative.components() {
            if missing_started {
                match component {
                    Component::Normal(part) => missing_tail.push(part.to_os_string()),
                    Component::CurDir => {}
                    _ => return Err("Local path traversal is denied".into()),
                }
                continue;
            }
            match component {
                Component::Normal(part) => current.push(part),
                Component::CurDir => continue,
                _ => return Err("Local path traversal is denied".into()),
            }
            match fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err("Local symlink traversal is denied".into());
                }
                Ok(metadata) if !metadata.is_dir() => {
                    return Err("Local destination parent is not a directory".into());
                }
                Ok(_) => {
                    deepest_existing = current.clone();
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    if let Component::Normal(part) = component {
                        missing_tail.push(part.to_os_string());
                    }
                    missing_started = true;
                }
                Err(error) => return Err(format!("Failed to revalidate local path: {error}")),
            }
        }
    }
    let canonical_existing = fs::canonicalize(&deepest_existing)
        .map_err(|error| format!("Failed to canonicalize destination parent: {error}"))?;
    if !canonical_existing.starts_with(root) {
        return Err("Local destination escapes the frozen root".into());
    }
    let mut resolved = canonical_existing;
    for part in missing_tail {
        resolved.push(part);
    }
    Ok(resolved)
}

fn ensure_local_parent_dirs(root: &Path, parent: &Path) -> Result<(), String> {
    if !parent.starts_with(root) {
        return Err("Local destination escapes the frozen root".into());
    }
    let relative = parent
        .strip_prefix(root)
        .map_err(|_| "Local destination escapes the frozen root".to_string())?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        match component {
            Component::Normal(part) => current.push(part),
            Component::CurDir => continue,
            _ => return Err("Local path traversal is denied".into()),
        }
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err("Local symlink traversal is denied".into());
            }
            Ok(metadata) if !metadata.is_dir() => {
                return Err("Local destination parent is not a directory".into());
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if let Err(create_error) = fs::create_dir(&current) {
                    if create_error.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(format!(
                            "Failed to create local destination directory: {create_error}"
                        ));
                    }
                }
                let metadata = fs::symlink_metadata(&current).map_err(|error| {
                    format!("Failed to revalidate local destination directory: {error}")
                })?;
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err("Local symlink traversal is denied".into());
                }
            }
            Err(error) => return Err(format!("Failed to revalidate local path: {error}")),
        }
    }
    Ok(())
}

fn local_candidate(root: &Path, requested: &str) -> Result<PathBuf, String> {
    let requested = Path::new(requested);
    // Joining onto a Windows verbatim root normalizes parent components away.
    // Reject them in the original request before that normalization can occur.
    if requested
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("Local path traversal is denied".into());
    }
    let candidate = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        root.join(requested)
    };
    if candidate
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("Local path traversal is denied".into());
    }
    Ok(candidate)
}

fn ensure_no_local_symlink(
    root: &Path,
    path: &Path,
    allow_missing_leaf: bool,
) -> Result<(), String> {
    if !path.starts_with(root) {
        return Err("Local path escapes the frozen root".into());
    }
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "Local path escapes the frozen root".to_string())?;
    let mut current = root.to_path_buf();
    let component_count = relative.components().count();
    for (index, component) in relative.components().enumerate() {
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err("Local symlink traversal is denied".into())
            }
            Ok(_) => {}
            Err(error)
                if allow_missing_leaf
                    && index + 1 == component_count
                    && error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if index + 1 < component_count {
                    return Err(format!(
                        "Local parent directory does not exist: {}",
                        current.display()
                    ));
                }
                return Err(format!(
                    "Local file or directory does not exist: {}",
                    current.display()
                ));
            }
            Err(error) => return Err(format!("Failed to revalidate local path: {error}")),
        }
    }
    Ok(())
}

fn ensure_absolute_no_symlink(path: &Path) -> Result<(), String> {
    let mut current = PathBuf::new();
    let mut root_seen = false;
    let total = path.components().count();
    for (index, component) in path.components().enumerate() {
        current.push(component.as_os_str());
        if matches!(component, Component::RootDir) {
            root_seen = true;
        }
        if !root_seen {
            continue;
        }
        let metadata = match fs::symlink_metadata(&current) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if index + 1 < total {
                    return Err(format!(
                        "Local parent directory does not exist: {}",
                        current.display()
                    ));
                }
                return Err(format!(
                    "Local file or directory does not exist: {}",
                    current.display()
                ));
            }
            Err(error) => return Err(format!("Failed to revalidate absolute local path: {error}")),
        };
        if metadata.file_type().is_symlink() {
            return Err("Local symlink traversal is denied".into());
        }
    }
    Ok(())
}

fn read_local_optional(
    path: &Path,
    limit: u64,
    operation: &FileOperationGuardNative,
) -> Result<Option<Vec<u8>>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            Err("Local destination is not a regular file".into())
        }
        Ok(_) => read_local_bounded(path, limit, operation).map(Some),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Failed to inspect local file: {error}")),
    }
}

fn read_local_bounded(
    path: &Path,
    limit: u64,
    operation: &FileOperationGuardNative,
) -> Result<Vec<u8>, String> {
    operation.ensure_active()?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let mut file = options
        .open(path)
        .map_err(|error| format!("Failed to open local file: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("Failed to inspect local file: {error}"))?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err("Local file failed native type or size bounds".into());
        }
    }
    if !metadata.is_file() || metadata.len() > limit {
        return Err("Local file failed native type or size bounds".into());
    }
    read_stream_bounded(&mut file, limit, operation)
}

fn write_local_atomic(
    root: &Path,
    destination: &Path,
    content: &[u8],
    expected_before: Option<&str>,
    operation: &FileOperationGuardNative,
) -> Result<(), String> {
    write_local_atomic_with_options(
        root,
        destination,
        content,
        expected_before,
        false,
        operation,
    )
}

fn write_local_atomic_with_options(
    root: &Path,
    destination: &Path,
    content: &[u8],
    expected_before: Option<&str>,
    create_missing_parents: bool,
    operation: &FileOperationGuardNative,
) -> Result<(), String> {
    operation.ensure_active()?;
    let parent = destination
        .parent()
        .ok_or_else(|| "Local destination has no parent".to_string())?;
    if create_missing_parents && expected_before.is_none() {
        ensure_local_parent_dirs(root, parent)?;
    }
    ensure_no_local_symlink(root, parent, false)?;
    let current = read_local_optional(destination, MAX_TRANSFER_BYTES, operation)?;
    match (expected_before, current.as_deref()) {
        (Some(expected), Some(bytes)) if sha256_hex(bytes) == expected => {}
        (Some(_), _) => return Err("Local file changed before atomic replacement".into()),
        (None, None) => {}
        (None, Some(_)) => {
            return Err("Local destination appeared before atomic replacement".into())
        }
    }
    let mut temp = NamedTempFile::new_in(parent)
        .map_err(|error| format!("Failed to create local write temp file: {error}"))?;
    let permissions = fs::symlink_metadata(destination)
        .ok()
        .filter(|metadata| !metadata.file_type().is_symlink() && metadata.is_file())
        .map(|metadata| metadata.permissions());
    temp.write_all(content)
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|error| format!("Failed to write local temp file: {error}"))?;
    if let Some(permissions) = permissions {
        temp.as_file()
            .set_permissions(permissions)
            .map_err(|error| format!("Failed to preserve local permissions: {error}"))?;
    }
    operation.ensure_active()?;
    ensure_no_local_symlink(root, parent, false)?;
    let current = read_local_optional(destination, MAX_TRANSFER_BYTES, operation)?;
    match (expected_before, current.as_deref()) {
        (Some(expected), Some(bytes)) if sha256_hex(bytes) == expected => {}
        (Some(_), _) => return Err("Local file drifted during atomic replacement".into()),
        (None, None) => {}
        (None, Some(_)) => {
            return Err("Local destination appeared during atomic replacement".into())
        }
    }
    temp.persist(destination)
        .map_err(|error| format!("Failed to atomically replace local file: {}", error.error))?;
    Ok(())
}

fn local_metadata(path: &Path) -> Result<CheckpointOriginalMetadataNative, String> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Default::default()),
        Err(error) => return Err(format!("Failed to inspect local metadata: {error}")),
    };
    #[cfg(unix)]
    let permissions = {
        use std::os::unix::fs::PermissionsExt;
        Some(metadata.permissions().mode())
    };
    #[cfg(not(unix))]
    let permissions = None;
    let modified_unix_ms = metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|value| value.as_millis().try_into().ok());
    Ok(CheckpointOriginalMetadataNative {
        permissions,
        modified_unix_ms,
        target_scope: None,
    })
}

pub(super) fn resolve_remote_root(sftp: &AgentSftp<'_>, root: &str) -> Result<String, String> {
    let normalized = normalize_remote_absolute(root)?;
    let stat = sftp
        .lstat(Path::new(&normalized))
        .map_err(|error| format!("Failed to inspect remote root: {error}"))?;
    if remote_kind(stat.perm) != "directory" {
        return Err("Remote root is not a directory".into());
    }
    let canonical = slash_path(
        &sftp
            .realpath(Path::new(&normalized))
            .map_err(|error| format!("Failed to canonicalize remote root: {error}"))?,
    );
    if canonical != normalized {
        return Err("Remote root contains a symlink or identity drift".into());
    }
    Ok(canonical)
}

trait RemotePathOps {
    fn lstat_path(&self, path: &Path) -> Result<ssh2::FileStat, ssh2::Error>;
    fn realpath_path(&self, path: &Path) -> Result<PathBuf, ssh2::Error>;
    fn mkdir_path(&self, path: &Path, mode: u32) -> Result<(), ssh2::Error>;
}

impl RemotePathOps for AgentSftp<'_> {
    fn lstat_path(&self, path: &Path) -> Result<ssh2::FileStat, ssh2::Error> {
        self.lstat(path)
    }

    fn realpath_path(&self, path: &Path) -> Result<PathBuf, ssh2::Error> {
        self.realpath(path)
    }

    fn mkdir_path(&self, path: &Path, mode: u32) -> Result<(), ssh2::Error> {
        self.mkdir(path, mode)
    }
}

pub(super) fn resolve_remote_path(
    sftp: &AgentSftp<'_>,
    root: &str,
    requested: &str,
    allow_missing_leaf: bool,
) -> Result<String, String> {
    resolve_remote_path_with_options(sftp, root, requested, allow_missing_leaf, false)
        .map(|(path, _)| path)
}

fn resolve_remote_path_with_options<S: RemotePathOps>(
    sftp: &S,
    root: &str,
    requested: &str,
    allow_missing_leaf: bool,
    allow_missing_parents: bool,
) -> Result<(String, bool), String> {
    if requested.contains('\\') {
        return Err("Remote paths must use POSIX separators".into());
    }
    let candidate = if requested.starts_with('/') {
        normalize_remote_absolute(requested)?
    } else {
        normalize_remote_absolute(&format!("{}/{}", root.trim_end_matches('/'), requested))?
    };
    if !remote_path_within(root, &candidate) {
        return Err("Remote path escapes the frozen root".into());
    }
    let relative = candidate
        .strip_prefix(root)
        .unwrap_or_default()
        .trim_start_matches('/');
    let components = relative
        .split('/')
        .filter(|component| !component.is_empty())
        .collect::<Vec<_>>();
    let mut current = root.trim_end_matches('/').to_string();
    if current.is_empty() {
        current.push('/');
    }
    let mut deepest_existing = current.clone();
    let mut missing_started = false;
    for (index, component) in components.iter().enumerate() {
        if current == "/" {
            current.push_str(component);
        } else {
            current.push('/');
            current.push_str(component);
        }
        if missing_started {
            continue;
        }
        let is_leaf = index + 1 == components.len();
        match sftp.lstat_path(Path::new(&current)) {
            Ok(stat) if remote_kind(stat.perm) == "symlink" => {
                return Err("Remote symlink traversal is denied".into())
            }
            Ok(stat) if !is_leaf && remote_kind(stat.perm) != "directory" => {
                return Err("Remote destination parent is not a directory".into())
            }
            Ok(_) => {
                deepest_existing = current.clone();
            }
            Err(error) if is_sftp_missing(&error) && is_leaf && allow_missing_leaf => {
                missing_started = true;
            }
            Err(error)
                if is_sftp_missing(&error)
                    && !is_leaf
                    && allow_missing_leaf
                    && allow_missing_parents =>
            {
                missing_started = true;
            }
            Err(error) if is_sftp_missing(&error) && !is_leaf => {
                return Err(format!("Remote parent directory does not exist: {current}"));
            }
            Err(error) if is_sftp_missing(&error) => {
                return Err(format!(
                    "Remote file or directory does not exist: {current}"
                ));
            }
            Err(error) => return Err(format!("Failed to revalidate remote path: {error}")),
        }
    }
    if !missing_started || deepest_existing != root {
        let canonical = slash_path(
            &sftp
                .realpath_path(Path::new(&deepest_existing))
                .map_err(|error| format!("Failed to canonicalize remote path: {error}"))?,
        );
        if canonical != deepest_existing || !remote_path_within(root, &canonical) {
            return Err("Remote path identity drifted or escaped its root".into());
        }
    }
    Ok((candidate, !missing_started))
}

fn ensure_remote_parent_dirs<S: RemotePathOps>(
    sftp: &S,
    root: &str,
    parent: &str,
    operation: &FileOperationGuardNative,
) -> Result<(), String> {
    if !remote_path_within(root, parent) {
        return Err("Remote destination escapes the frozen root".into());
    }
    let relative = parent
        .strip_prefix(root)
        .unwrap_or_default()
        .trim_start_matches('/');
    let mut current = root.trim_end_matches('/').to_string();
    if current.is_empty() {
        current.push('/');
    }
    for component in relative
        .split('/')
        .filter(|component| !component.is_empty())
    {
        if component == "." {
            continue;
        }
        if component == ".." {
            return Err("Remote path traversal is denied".into());
        }
        operation.ensure_active()?;
        if current == "/" {
            current.push_str(component);
        } else {
            current.push('/');
            current.push_str(component);
        }
        match sftp.lstat_path(Path::new(&current)) {
            Ok(stat) if remote_kind(stat.perm) == "symlink" => {
                return Err("Remote symlink traversal is denied".into());
            }
            Ok(stat) if remote_kind(stat.perm) != "directory" => {
                return Err("Remote destination parent is not a directory".into());
            }
            Ok(_) => {}
            Err(error) if is_sftp_missing(&error) => {
                if let Err(create_error) = sftp.mkdir_path(Path::new(&current), 0o755) {
                    match sftp.lstat_path(Path::new(&current)) {
                        Ok(stat) if remote_kind(stat.perm) == "symlink" => {
                            return Err("Remote symlink traversal is denied".into());
                        }
                        Ok(stat) if remote_kind(stat.perm) == "directory" => {}
                        Ok(_) => {
                            return Err("Remote destination parent is not a directory".into());
                        }
                        Err(_) => {
                            return Err(format!(
                                "Failed to create remote destination directory {current}: {create_error}"
                            ));
                        }
                    }
                } else {
                    let stat = sftp.lstat_path(Path::new(&current)).map_err(|error| {
                        format!("Failed to revalidate remote destination directory: {error}")
                    })?;
                    if remote_kind(stat.perm) == "symlink" {
                        return Err("Remote symlink traversal is denied".into());
                    }
                    if remote_kind(stat.perm) != "directory" {
                        return Err("Remote destination parent is not a directory".into());
                    }
                }
            }
            Err(error) => return Err(format!("Failed to revalidate remote path: {error}")),
        }
    }
    Ok(())
}

fn normalize_remote_absolute(path: &str) -> Result<String, String> {
    if !path.starts_with('/') || path.contains('\0') {
        return Err("Remote path must be absolute and contain no NUL".into());
    }
    let mut components = Vec::new();
    for component in path.split('/') {
        match component {
            "" | "." => {}
            ".." => return Err("Remote path traversal is denied".into()),
            value if value.chars().any(char::is_control) => {
                return Err("Remote path contains control characters".into())
            }
            value => components.push(value),
        }
    }
    Ok(format!("/{}", components.join("/")))
}

fn remote_path_within(root: &str, path: &str) -> bool {
    root == "/"
        || path == root
        || path
            .strip_prefix(root)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn read_remote_optional(
    sftp: &AgentSftp<'_>,
    path: &str,
    limit: u64,
    operation: &FileOperationGuardNative,
) -> Result<Option<Vec<u8>>, String> {
    match sftp.lstat(Path::new(path)) {
        Ok(stat) if remote_kind(stat.perm) != "file" => {
            Err("Remote destination is not a regular file".into())
        }
        Ok(_) => read_remote_bounded(sftp, path, limit, operation).map(Some),
        Err(error) if is_sftp_missing(&error) => Ok(None),
        Err(error) => Err(format!("Failed to inspect remote file: {error}")),
    }
}

fn read_remote_bounded(
    sftp: &AgentSftp<'_>,
    path: &str,
    limit: u64,
    operation: &FileOperationGuardNative,
) -> Result<Vec<u8>, String> {
    operation.ensure_active()?;
    let stat = sftp
        .lstat(Path::new(path))
        .map_err(|error| format!("Failed to inspect remote file: {error}"))?;
    if remote_kind(stat.perm) != "file" || stat.size.unwrap_or(0) > limit {
        return Err("Remote file failed native type or size bounds".into());
    }
    read_remote_open_bounded(sftp, path, limit, operation)
}

fn read_remote_open_bounded(
    sftp: &AgentSftp<'_>,
    path: &str,
    limit: u64,
    operation: &FileOperationGuardNative,
) -> Result<Vec<u8>, String> {
    operation.ensure_active()?;
    let mut file = sftp
        .open(Path::new(path))
        .map_err(|error| format!("Failed to open remote file: {error}"))?;
    read_stream_bounded(&mut file, limit, operation)
}

fn effective_remote_permissions(
    override_permissions: Option<u32>,
    existing_permissions: Option<u32>,
) -> Option<u32> {
    override_permissions
        .map(|mode| mode & 0o7777)
        .or(existing_permissions)
}

#[allow(clippy::too_many_arguments)]
fn write_remote_atomic(
    sftp: &AgentSftp<'_>,
    root: &str,
    destination: &str,
    content: &[u8],
    expected_before: Option<&str>,
    create_missing_parents: bool,
    override_permissions: Option<u32>,
    operation: &FileOperationGuardNative,
) -> Result<(), String> {
    operation.ensure_active()?;
    let parent = destination
        .rsplit_once('/')
        .map(|(parent, _)| if parent.is_empty() { "/" } else { parent })
        .ok_or_else(|| "Remote destination has no parent".to_string())?;
    if create_missing_parents && expected_before.is_none() {
        ensure_remote_parent_dirs(sftp, root, parent, operation)?;
    }
    let parent = resolve_remote_path(sftp, root, parent, false)?;
    let existing_permissions = sftp
        .lstat(Path::new(destination))
        .ok()
        .and_then(|stat| stat.perm);
    let current = read_remote_optional(sftp, destination, MAX_TRANSFER_BYTES, operation)?;
    match (expected_before, current.as_deref()) {
        (Some(expected), Some(bytes)) if sha256_hex(bytes) == expected => {}
        (Some(_), _) => return Err("Remote file changed before atomic replacement".into()),
        (None, None) => {}
        (None, Some(_)) => {
            return Err("Remote destination appeared before atomic replacement".into())
        }
    }
    let name = destination.rsplit('/').next().unwrap_or("file");
    let temp_path = format!("{parent}/.shellspan-{}-{name}", Uuid::new_v4().simple());
    let mut temp = sftp
        .create_exclusive(Path::new(&temp_path))
        .map_err(|error| format!("Failed to create remote temp file: {error}"))?;
    let write_result = write_stream(&mut temp, content, operation);
    if let Err(error) = write_result {
        let _ = sftp.unlink(Path::new(&temp_path));
        return Err(error);
    }
    temp.flush()
        .map_err(|error| format!("Failed to flush remote temp file: {error}"))?;
    temp.close()
        .map_err(|error| format!("Failed to close remote temp file: {error}"))?;
    let staged = match read_remote_bounded(sftp, &temp_path, MAX_TRANSFER_BYTES, operation) {
        Ok(staged) => staged,
        Err(error) => {
            let _ = sftp.unlink(Path::new(&temp_path));
            return Err(error);
        }
    };
    if staged != content {
        let _ = sftp.unlink(Path::new(&temp_path));
        return Err("Remote temp file digest verification failed".into());
    }
    if let Some(permissions) =
        effective_remote_permissions(override_permissions, existing_permissions)
    {
        if let Err(error) = sftp.setstat(
            Path::new(&temp_path),
            ssh2::FileStat {
                size: None,
                uid: None,
                gid: None,
                perm: Some(permissions),
                atime: None,
                mtime: None,
            },
        ) {
            if override_permissions.is_some() {
                log::warn!(
                    "Failed to restore remote checkpoint permissions on {}: {}",
                    crate::redaction::redact_sensitive_text(destination),
                    error
                );
            } else {
                let _ = sftp.unlink(Path::new(&temp_path));
                return Err(format!("Failed to preserve remote permissions: {error}"));
            }
        }
    }
    operation.ensure_active()?;
    let _ = resolve_remote_path(sftp, root, &parent, false)?;
    let current = read_remote_optional(sftp, destination, MAX_TRANSFER_BYTES, operation)?;
    match (expected_before, current.as_deref()) {
        (Some(expected), Some(bytes)) if sha256_hex(bytes) == expected => {}
        (Some(_), _) => {
            let _ = sftp.unlink(Path::new(&temp_path));
            return Err("Remote file drifted during atomic replacement".into());
        }
        (None, None) => {}
        (None, Some(_)) => {
            let _ = sftp.unlink(Path::new(&temp_path));
            return Err("Remote destination appeared during atomic replacement".into());
        }
    }
    let backup_path = expected_before.map(|_| {
        format!(
            "{parent}/.shellspan-backup-{}-{name}",
            Uuid::new_v4().simple()
        )
    });
    if let Some(backup) = backup_path.as_deref() {
        sftp.rename(
            Path::new(destination),
            Path::new(backup),
            Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
        )
        .map_err(|error| format!("Failed to stage remote replacement backup: {error}"))?;
    }
    match sftp.rename(
        Path::new(&temp_path),
        Path::new(destination),
        Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
    ) {
        Ok(()) => {
            if let Some(backup) = backup_path {
                sftp.unlink(Path::new(&backup)).map_err(|error| {
                    format!("Remote write succeeded but backup cleanup failed: {error}")
                })?;
            }
            Ok(())
        }
        Err(error) => {
            let _ = sftp.unlink(Path::new(&temp_path));
            if let Some(backup) = backup_path {
                let rollback = sftp.rename(
                    Path::new(&backup),
                    Path::new(destination),
                    Some(RenameFlags::ATOMIC | RenameFlags::NATIVE),
                );
                if rollback.is_err() {
                    return Err(format!(
                        "Remote atomic replacement failed and rollback was not confirmed: {error}"
                    ));
                }
            }
            Err(format!("Failed to atomically replace remote file: {error}"))
        }
    }
}

fn read_stream_bounded<R: Read>(
    reader: &mut R,
    limit: u64,
    operation: &FileOperationGuardNative,
) -> Result<Vec<u8>, String> {
    super::scoped_read::read_bounded_checked(reader, limit as usize, || {
        operation
            .ensure_active()
            .map_err(|_| super::scoped_read::ScopeReadError::Cancelled)
    })
    .map_err(|error| format!("Native bounded read failed: {error}"))
}

fn write_stream<W: Write>(
    writer: &mut W,
    content: &[u8],
    operation: &FileOperationGuardNative,
) -> Result<(), String> {
    for chunk in content.chunks(64 * 1024) {
        operation.ensure_active()?;
        writer
            .write_all(chunk)
            .map_err(|error| format!("Failed to write file bytes: {error}"))?;
    }
    Ok(())
}

fn is_sftp_missing(error: &ssh2::Error) -> bool {
    matches!(error.code(), ssh2::ErrorCode::SFTP(2))
}

fn remote_kind(permissions: Option<u32>) -> &'static str {
    match permissions.unwrap_or(0) & 0o170000 {
        0o040000 => "directory",
        0o100000 => "file",
        0o120000 => "symlink",
        _ => "other",
    }
}

fn file_kind(file_type: fs::FileType) -> &'static str {
    if file_type.is_symlink() {
        "symlink"
    } else if file_type.is_dir() {
        "directory"
    } else if file_type.is_file() {
        "file"
    } else {
        "other"
    }
}

fn slash_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn detect_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8 * 1024).any(|byte| *byte == 0) || std::str::from_utf8(bytes).is_err()
}

fn managed_sandbox_root(checkpoint_root: &Path, target: &AgentToolTargetNative) -> Option<PathBuf> {
    let AgentToolTargetNative::Local {
        cwd: Some(root), ..
    } = target
    else {
        return None;
    };
    let canonical_root = fs::canonicalize(root).ok()?;
    let canonical_data = fs::canonicalize(checkpoint_root).ok()?;
    let is_hex32 = |name: &str| {
        name.len() == 32
            && name
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    };
    let layout = crate::storage_layout::StorageLayout::new(&canonical_data);
    let sandboxes = layout.sandboxes_dir();
    #[cfg(not(windows))]
    {
        if canonical_root.file_name().and_then(|n| n.to_str()) == Some("workspace") {
            if let Some(anchor) = canonical_root.parent() {
                if anchor.parent() == Some(sandboxes.as_path())
                    && anchor
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(is_hex32)
                {
                    return Some(canonical_root);
                }
            }
        }
    }
    #[cfg(windows)]
    {
        if canonical_root.parent() == Some(sandboxes.as_path())
            && canonical_root
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(is_hex32)
        {
            return Some(canonical_root);
        }
    }
    None
}

fn path_is_sensitive_in_root(path: &str, managed_root: Option<&Path>) -> bool {
    if super::path_is_sensitive_for_managed_root(path, managed_root) {
        return true;
    }
    if let Some(root) = managed_root {
        let normalized_path = path.replace('\\', "/");
        let normalized_root = root.to_string_lossy().replace('\\', "/");
        let trimmed_root = normalized_root.trim_end_matches('/');
        if normalized_path == trimmed_root {
            return false;
        }
        if let Some(rest) = normalized_path
            .strip_prefix(trimmed_root)
            .and_then(|s| s.strip_prefix('/'))
        {
            return path_is_sensitive(rest);
        }
    }
    path_is_sensitive(path)
}

fn path_is_sensitive(path: &str) -> bool {
    if super::path_is_sensitive_native(path) {
        return true;
    }
    let lower = path.to_ascii_lowercase();
    lower.split(['/', '\\']).any(|component| {
        component == ".env"
            || component.starts_with(".env.")
            || component == ".ssh"
            || component == ".aws"
            || component == ".gnupg"
            || component.contains("secret")
            || component.contains("credential")
            || component.ends_with(".pem")
            || component.ends_with(".key")
            || component.ends_with(".pfx")
    })
}

fn listing_digest<T: Serialize>(value: &T) -> Result<String, String> {
    let bytes = serde_json::to_vec(value)
        .map_err(|error| format!("Failed to bind pagination cursor: {error}"))?;
    Ok(sha256_hex(&bytes))
}

fn encode_cursor(offset: usize, digest: &str) -> String {
    URL_SAFE_NO_PAD.encode(format!("{offset}:{digest}"))
}

fn decode_cursor(cursor: Option<&str>, digest: &str) -> Result<usize, String> {
    let Some(cursor) = cursor else {
        return Ok(0);
    };
    let decoded = URL_SAFE_NO_PAD
        .decode(cursor)
        .map_err(|_| "Pagination cursor is invalid".to_string())?;
    let decoded =
        std::str::from_utf8(&decoded).map_err(|_| "Pagination cursor is invalid".to_string())?;
    let (offset, cursor_digest) = decoded
        .split_once(':')
        .ok_or_else(|| "Pagination cursor is invalid".to_string())?;
    if cursor_digest != digest {
        return Err("Pagination cursor no longer matches the target snapshot".into());
    }
    offset
        .parse::<usize>()
        .map_err(|_| "Pagination cursor is invalid".to_string())
}

fn matches_globs(path: &str, globs: &[String]) -> bool {
    globs.is_empty() || globs.iter().any(|glob| wildcard_match(glob, path))
}

fn wildcard_match(pattern: &str, value: &str) -> bool {
    let pattern = pattern.as_bytes();
    let value = value.as_bytes();
    let (mut pattern_index, mut value_index, mut star, mut retry) = (0, 0, None, 0);
    while value_index < value.len() {
        if pattern_index < pattern.len()
            && (pattern[pattern_index] == b'?' || pattern[pattern_index] == value[value_index])
        {
            pattern_index += 1;
            value_index += 1;
        } else if pattern_index < pattern.len() && pattern[pattern_index] == b'*' {
            star = Some(pattern_index);
            pattern_index += 1;
            retry = value_index;
        } else if let Some(star_index) = star {
            pattern_index = star_index + 1;
            retry += 1;
            value_index = retry;
        } else {
            return false;
        }
    }
    while pattern_index < pattern.len() && pattern[pattern_index] == b'*' {
        pattern_index += 1;
    }
    pattern_index == pattern.len()
}

fn contains_query(value: &str, query: &str, case_sensitive: bool) -> bool {
    find_query(value, query, case_sensitive).is_some()
}

fn find_query(value: &str, query: &str, case_sensitive: bool) -> Option<usize> {
    if case_sensitive {
        value.find(query)
    } else {
        value.to_lowercase().find(&query.to_lowercase())
    }
}

fn truncate_utf8(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_string();
    }
    let mut end = limit;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

#[cfg(test)]
#[path = "live_write_file.rs"]
mod live_write_file;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_file_pages_real_utf8_source_without_losing_characters() {
        let workspace = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(workspace.path()).unwrap();
        let runtime = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime.path().join("read.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let known_hosts = runtime.path().join("known_hosts");
        let source = include_str!("../../../../AGENTS.md");
        fs::write(root.join("AGENTS.md"), source).unwrap();
        let run = |encoding: &str, offset: usize, max_bytes: usize| {
            let call = AgentToolCallNative {
                request_id: "read-request".into(),
                call_id: Uuid::new_v4().to_string(),
                tool_name: "read_file".into(),
                arguments: json!({
                    "path": "AGENTS.md", "encoding": encoding,
                    "offset": offset, "maxBytes": max_bytes
                }),
                target: AgentToolTargetNative::Local {
                    target_id: "local".into(),
                    session_id: "terminal".into(),
                    cwd: Some(root.to_string_lossy().into()),
                },
                capability_id: "read".into(),
            };
            execute_file_tool_native(FileExecutionContextNative {
                task_id: "read-task",
                call: &call,
                database: &database,
                credentials: &credentials,
                known_hosts_path: &known_hosts,
                checkpoint_root: runtime.path(),
                checkpoints: &checkpoints,
                operations: &operations,
            })
        };
        let (multibyte_offset, character) = source
            .char_indices()
            .find(|(_, character)| character.len_utf8() > 1)
            .unwrap();
        let page = run("utf8", 0, multibyte_offset + 1).unwrap();
        assert_eq!(
            page.data["path"],
            crate::portable_local_path(&root.join("AGENTS.md"))
        );
        assert_eq!(
            fs::read_to_string(page.data["path"].as_str().unwrap()).unwrap(),
            source
        );
        assert_eq!(page.data["content"], &source[..multibyte_offset]);
        assert_eq!(page.data["readBytes"], multibyte_offset);
        assert_eq!(page.data["nextOffset"], multibyte_offset);
        assert!(page.truncated);
        assert!(run("utf8", multibyte_offset, 1)
            .err()
            .unwrap()
            .contains("too small for the next UTF-8 character"));
        let aligned = run("utf8", multibyte_offset + 1, 100).unwrap();
        assert_eq!(aligned.data["offset"], multibyte_offset);
        assert_eq!(aligned.data["alignedFromOffset"], multibyte_offset + 1);
        assert!(aligned.data["content"]
            .as_str()
            .unwrap()
            .starts_with(character));
        assert_eq!(
            aligned.data["nextOffset"].as_u64().unwrap() as usize,
            multibyte_offset + aligned.data["readBytes"].as_u64().unwrap() as usize
        );
        assert!(page.data.get("alignedFromOffset").is_none());
        assert!(run("utf8", 0, 0)
            .err()
            .unwrap()
            .contains("positive integer"));
        assert!(run("utf8", source.len() + 1, 100)
            .err()
            .unwrap()
            .contains("beyond the file"));
        for max_bytes in [7, 1400] {
            let mut offset = 0;
            let mut reconstructed = String::new();
            loop {
                let page = run("utf8", offset, max_bytes).unwrap();
                let content = page.data["content"].as_str().unwrap();
                let next = page.data["nextOffset"].as_u64().unwrap() as usize;
                assert_eq!(page.data["offset"], offset);
                assert_eq!(page.data["readBytes"], content.len());
                assert_eq!(next, offset + content.len());
                assert!(content.len() <= max_bytes);
                assert!(next > offset);
                reconstructed.push_str(content);
                offset = next;
                if !page.truncated {
                    break;
                }
            }
            assert_eq!(reconstructed, source);
            let eof = run("utf8", offset, max_bytes).unwrap();
            assert_eq!(eof.data["content"], "");
            assert_eq!(eof.data["readBytes"], 0);
            assert_eq!(eof.data["nextOffset"], source.len());
            assert!(!eof.truncated);
        }
        let raw = run("base64", multibyte_offset + 1, character.len_utf8() - 1).unwrap();
        assert_eq!(
            STANDARD
                .decode(raw.data["content"].as_str().unwrap())
                .unwrap(),
            source.as_bytes()[multibyte_offset + 1..multibyte_offset + character.len_utf8()]
        );
        assert_eq!(
            raw.data["nextOffset"],
            multibyte_offset + character.len_utf8()
        );
        assert_eq!(fs::read_to_string(root.join("AGENTS.md")).unwrap(), source);
    }

    #[cfg(unix)]
    #[test]
    fn file_driver_rejects_root_ancestor_replacement_before_reading() {
        let temporary = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(temporary.path()).unwrap();
        let root = base.join("parent/workspace");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("data.rs"), include_bytes!("filesystem.rs")).unwrap();
        let database = Database::open(&base.join("runtime.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let call = AgentToolCallNative {
            request_id: "root-read".into(),
            call_id: "read".into(),
            tool_name: "read_file".into(),
            arguments: json!({"path":"data.rs", "encoding":"utf8"}),
            target: AgentToolTargetNative::Local {
                target_id: "local".into(),
                session_id: "terminal".into(),
                cwd: Some(root.to_string_lossy().into()),
            },
            capability_id: "read-capability".into(),
        };
        let scope = super::super::inspect_call_policy_scope_native(&call).unwrap();
        let engine = super::super::NativeToolEngine::default();
        let effect = super::super::assess_effect_native(
            &engine.tool("read_file").unwrap().descriptor,
            &call,
        )
        .unwrap();
        assert!(
            !super::super::review_call(
                crate::agent_runtime::AgentPermissionModeNative::ScopedAutopilot,
                &call,
                &effect,
                &scope,
                None
            )
            .requires_approval
        );
        fs::create_dir_all(base.join(".ssh/workspace")).unwrap();
        fs::write(
            base.join(".ssh/workspace/data.rs"),
            include_bytes!("call_policy.rs"),
        )
        .unwrap();
        fs::rename(base.join("parent"), base.join("original-parent")).unwrap();
        std::os::unix::fs::symlink(base.join(".ssh"), base.join("parent")).unwrap();
        assert!(preview_file_call_native(
            &call,
            &database,
            &credentials,
            &base.join("known_hosts"),
            None
        )
        .unwrap_err()
        .starts_with("AGENT_UNSAFE_FILE_ROOT"));
        let result = execute_file_tool_native(FileExecutionContextNative {
            task_id: "read-task",
            call: &call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &base.join("known_hosts"),
            checkpoint_root: &base,
            checkpoints: &checkpoints,
            operations: &operations,
        });
        assert!(result.err().unwrap().contains("symlink ancestors"));
        assert_eq!(
            fs::read(base.join(".ssh/workspace/data.rs")).unwrap(),
            include_bytes!("call_policy.rs")
        );
    }

    fn trash_call(root: &Path, path: &str, contents: &[u8]) -> AgentToolCallNative {
        AgentToolCallNative {
            request_id: "trash-request".into(),
            call_id: Uuid::new_v4().to_string(),
            tool_name: "trash_file".into(),
            arguments: json!({"path": path, "expectedSha256": sha256_hex(contents)}),
            target: AgentToolTargetNative::Local {
                target_id: "local".into(),
                session_id: "terminal".into(),
                cwd: Some(root.to_string_lossy().into()),
            },
            capability_id: "trash-test".into(),
        }
    }

    #[test]
    fn trash_file_revalidates_contents_and_rejects_directories_and_escapes() {
        let workspace = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(workspace.path()).unwrap();
        let content = include_bytes!("call_policy.rs");
        fs::write(root.join("policy.rs"), content).unwrap();
        let call = trash_call(&root, "policy.rs", content);
        assert_eq!(validate_trash_file(&call).unwrap(), root.join("policy.rs"));
        fs::write(root.join("policy.rs"), include_bytes!("capability.rs")).unwrap();
        assert!(validate_trash_file(&call)
            .unwrap_err()
            .contains("digest precondition"));
        assert!(root.join("policy.rs").exists());
        for path in [".", "../outside", "missing"] {
            assert!(
                validate_trash_file(&trash_call(&root, path, content)).is_err(),
                "{path}"
            );
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("policy.rs"), root.join("link")).unwrap();
            assert!(validate_trash_file(&trash_call(&root, "link", content))
                .unwrap_err()
                .contains("symlink"));
            std::os::unix::fs::symlink(&root, root.join("linked-directory")).unwrap();
            assert!(
                validate_trash_file(&trash_call(&root, "linked-directory/policy.rs", content))
                    .unwrap_err()
                    .contains("symlink")
            );
        }
        let mut unrooted = call;
        unrooted.target = AgentToolTargetNative::Local {
            target_id: "local".into(),
            session_id: "terminal".into(),
            cwd: None,
        };
        assert!(validate_trash_file(&unrooted)
            .unwrap_err()
            .contains("frozen local workspace"));
    }

    #[test]
    fn trash_file_driver_moves_a_real_file_to_system_trash() {
        let workspace = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(workspace.path()).unwrap();
        let runtime = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime.path().join("trash.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let filename = format!("shellspan-trash-test-{}.rs", Uuid::new_v4());
        let original = root.join(&filename);
        let content = include_bytes!("call_policy.rs");
        fs::write(&original, content).unwrap();
        let call = trash_call(&root, &filename, content);
        let guard = operations.begin("trash-task", &call.call_id).unwrap();
        operations.cancel_task("trash-task").unwrap();
        let cancelled = execute_trash_file(
            &FileExecutionContextNative {
                task_id: "trash-task",
                call: &call,
                database: &database,
                credentials: &credentials,
                known_hosts_path: &runtime.path().join("known_hosts"),
                checkpoint_root: runtime.path(),
                checkpoints: &checkpoints,
                operations: &operations,
            },
            &guard,
        );
        assert!(cancelled.err().unwrap().contains("cancelled"));
        assert_eq!(fs::read(&original).unwrap(), content);
        drop(guard);
        let result = execute_file_tool_native(FileExecutionContextNative {
            task_id: "trash-task",
            call: &call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &runtime.path().join("known_hosts"),
            checkpoint_root: runtime.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(result.data["trashed"], true);
        assert_eq!(result.data["recovery"], "systemTrash");
        assert!(!original.exists());
        #[cfg(target_os = "macos")]
        {
            use core_foundation::base::TCFType;
            // Foundation's system Trash uses the login user's home even when
            // the test process deliberately runs with an isolated HOME.
            #[link(name = "Foundation", kind = "framework")]
            unsafe extern "C" {
                fn NSHomeDirectory() -> core_foundation_sys::string::CFStringRef;
            }
            let system_home = unsafe {
                let home = NSHomeDirectory();
                assert!(!home.is_null());
                core_foundation::string::CFString::wrap_under_get_rule(home).to_string()
            };
            let trashed = PathBuf::from(system_home).join(".Trash").join(&filename);
            assert_eq!(fs::read(&trashed).unwrap(), content);
            fs::rename(&trashed, &original).unwrap();
            assert_eq!(fs::read(&original).unwrap(), content);
        }
        #[cfg(any(target_os = "linux", target_os = "windows"))]
        {
            let items: Vec<_> = trash::os_limited::list()
                .unwrap()
                .into_iter()
                .filter(|item| {
                    let path = item.original_path();
                    path.file_name() == original.file_name()
                        && path
                            .parent()
                            .and_then(|parent| fs::canonicalize(parent).ok())
                            .as_deref()
                            == original.parent()
                })
                .collect();
            assert_eq!(items.len(), 1);
            trash::os_limited::restore_all(items).unwrap();
            assert_eq!(fs::read(&original).unwrap(), content);
        }
    }

    #[test]
    fn search_text_accepts_files_and_directories_with_literal_queries_and_pagination() {
        let workspace = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(workspace.path()).unwrap();
        let runtime = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime.path().join("search.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let known_hosts = runtime.path().join("known_hosts");
        // Search actual Rust source through the production file-tool entry point.
        let source = include_str!("filesystem.rs");
        fs::write(root.join("filesystem.rs"), source).unwrap();
        let run = |arguments: Value| {
            let call = AgentToolCallNative {
                request_id: "search-request".into(),
                call_id: Uuid::new_v4().to_string(),
                tool_name: "search_text".into(),
                arguments,
                target: AgentToolTargetNative::Local {
                    target_id: "local".into(),
                    session_id: "terminal".into(),
                    cwd: Some(root.to_string_lossy().into()),
                },
                capability_id: "search".into(),
            };
            execute_file_tool_native(FileExecutionContextNative {
                task_id: "search-task",
                call: &call,
                database: &database,
                credentials: &credentials,
                known_hosts_path: &known_hosts,
                checkpoint_root: runtime.path(),
                checkpoints: &checkpoints,
                operations: &operations,
            })
        };
        let mut arguments = json!({
            "path": root.join("filesystem.rs"), "mode": "content",
            "query": "fn ", "maxResults": 1
        });
        let first = run(arguments.clone()).unwrap();
        assert_eq!(first.data["matches"].as_array().unwrap().len(), 1);
        let expected_path = if cfg!(windows) {
            crate::portable_local_path(&root.join("filesystem.rs"))
        } else {
            root.join("filesystem.rs").to_string_lossy().into_owned()
        };
        assert_eq!(first.data["matches"][0]["path"], json!(expected_path));
        assert_eq!(first.data["truncated"], true);
        arguments["cursor"] = first.data["nextCursor"].clone();
        let second = run(arguments.clone()).unwrap();
        assert_ne!(
            first.data["matches"][0]["line"],
            second.data["matches"][0]["line"]
        );
        arguments.as_object_mut().unwrap().remove("cursor");
        arguments["path"] = json!(".");
        assert_eq!(
            run(arguments.clone()).unwrap().data["matches"],
            first.data["matches"]
        );
        arguments["path"] = json!("filesystem.rs");
        arguments["globs"] = json!(["*.jsonl"]);
        assert_eq!(run(arguments.clone()).unwrap().data["matches"], json!([]));
        arguments["globs"] = json!(["*/filesystem.rs"]);
        arguments["mode"] = json!("fileName");
        arguments["query"] = json!("filesystem");
        assert_eq!(
            run(arguments.clone()).unwrap().data["matches"][0]["line"],
            Value::Null
        );
        arguments["query"] = json!(["filesystem", "missing"].join("|"));
        assert_eq!(run(arguments.clone()).unwrap().data["matches"], json!([]));
        arguments["path"] = json!("../outside");
        assert!(run(arguments.clone()).err().unwrap().contains("traversal"));
        arguments["path"] = json!(fs::canonicalize(runtime.path()).unwrap());
        assert!(run(arguments.clone())
            .err()
            .unwrap()
            .contains("frozen root"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("filesystem.rs"), root.join("link.rs")).unwrap();
            arguments["path"] = json!("link.rs");
            assert!(run(arguments).err().unwrap().contains("symlink"));
        }
        assert!(resolve_local_existing(&root, "filesystem.rs", true)
            .unwrap_err()
            .contains("must be a directory"));
        assert!(resolve_local_existing(&root, ".", false)
            .unwrap_err()
            .contains("must be a regular file"));
    }

    #[test]
    fn local_scope_rejects_parent_and_symlink_escape() {
        let root = tempfile::tempdir().unwrap();
        assert!(resolve_local_destination(root.path(), "../outside").is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.path().parent().unwrap(), root.path().join("link"))
                .unwrap();
            assert!(resolve_local_destination(root.path(), "link/file").is_err());
        }
    }

    #[test]
    fn local_scope_resolves_files_under_a_noncanonical_root() {
        let workspace = tempfile::tempdir().unwrap();
        fs::write(
            workspace.path().join("source.rs"),
            include_bytes!("filesystem.rs"),
        )
        .unwrap();
        let root = canonical_local_root(workspace.path()).unwrap();
        assert_eq!(root, fs::canonicalize(workspace.path()).unwrap());
        assert_eq!(
            resolve_local_existing(&root, "source.rs", false).unwrap(),
            fs::canonicalize(workspace.path().join("source.rs")).unwrap()
        );
        assert_eq!(
            resolve_local_destination(&root, "new.rs").unwrap(),
            root.join("new.rs")
        );
    }

    #[test]
    fn local_scope_rejects_parent_components_before_joining_canonical_root() {
        let workspace = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(workspace.path()).unwrap();
        let source = include_str!("filesystem.rs");
        fs::write(root.join("filesystem.rs"), source).unwrap();
        fs::create_dir(root.join("nested")).unwrap();

        let requests = [
            "../outside",
            "nested/../filesystem.rs",
            "./nested/../../outside",
            #[cfg(windows)]
            r"..\outside",
            #[cfg(windows)]
            r"nested\..\filesystem.rs",
        ];
        for requested in requests {
            assert_eq!(
                resolve_local_search_path(&root, requested).unwrap_err(),
                "Local path traversal is denied",
                "search accepted or misclassified {requested}"
            );
            assert_eq!(
                resolve_local_destination(&root, requested).unwrap_err(),
                "Local path traversal is denied",
                "destination accepted or misclassified {requested}"
            );
        }
        assert_eq!(
            fs::read(resolve_local_search_path(&root, "filesystem.rs").unwrap()).unwrap(),
            source.as_bytes()
        );
    }

    #[test]
    fn cursors_are_bound_to_the_exact_listing_digest() {
        let cursor = encode_cursor(10, &"a".repeat(64));
        assert_eq!(decode_cursor(Some(&cursor), &"a".repeat(64)).unwrap(), 10);
        assert!(decode_cursor(Some(&cursor), &"b".repeat(64)).is_err());
    }

    #[test]
    fn wildcard_matching_is_native_and_bounded() {
        assert!(wildcard_match("*.rs", "src/main.rs"));
        assert!(!wildcard_match("*.toml", "src/main.rs"));
    }

    #[test]
    fn file_operation_cancellation_is_observed_by_active_native_work() {
        let registry = FileOperationRegistryNative::default();
        let operation = registry.begin("task-cancel", "call-cancel").unwrap();
        registry.cancel_task("task-cancel").unwrap();

        assert_eq!(
            operation.ensure_active().unwrap_err(),
            "File operation was cancelled"
        );
    }

    #[test]
    fn transfer_overwrite_requires_exact_destination_digest() {
        let content = b"existing";
        let base = TransferFileArgumentsNative {
            direction: TransferDirectionNative::Upload,
            source_path: "source.txt".into(),
            destination_path: "destination.txt".into(),
            overwrite: false,
            expected_sha256: Some(sha256_hex(b"source")),
            destination_sha256: None,
            max_bytes: None,
        };
        assert_eq!(
            validate_overwrite_precondition(&base, Some(content)).unwrap_err(),
            "Transfer destination already exists"
        );

        let mut overwrite = base;
        overwrite.overwrite = true;
        assert_eq!(
            validate_overwrite_precondition(&overwrite, Some(content)).unwrap_err(),
            "Overwrite requires the destination digest precondition"
        );
        overwrite.destination_sha256 = Some(sha256_hex(b"wrong"));
        let mismatch = validate_overwrite_precondition(&overwrite, Some(content)).unwrap_err();
        assert!(mismatch.starts_with("Transfer destination digest precondition failed"));
        assert!(mismatch.contains(&sha256_hex(b"wrong")));
        assert!(mismatch.contains(&sha256_hex(content)));
        overwrite.destination_sha256 = Some(sha256_hex(content));
        validate_overwrite_precondition(&overwrite, Some(content)).unwrap();
    }

    #[test]
    fn local_atomic_write_rechecks_digest_and_round_trips() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("config.txt");
        fs::write(&path, b"before").unwrap();
        let registry = FileOperationRegistryNative::default();
        let operation = registry.begin("task", "call").unwrap();
        write_local_atomic(
            root.path(),
            &path,
            b"after",
            Some(&sha256_hex(b"before")),
            &operation,
        )
        .unwrap();
        assert_eq!(fs::read(path).unwrap(), b"after");
    }

    #[test]
    fn edit_file_changes_long_lines_and_rejects_ambiguous_or_stale_edits() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime_root.path().join("edit.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let path = workspace.path().join("app.js");
        let original = format!(
            "const data = \"{}中文\";\r\n// keep aaa\r\n",
            "x".repeat(9000)
        );
        fs::write(&path, &original).unwrap();
        let make_call = |old: &str, new: &str, digest: &str| AgentToolCallNative {
            request_id: "edit-request".into(),
            call_id: Uuid::new_v4().to_string(),
            tool_name: "edit_file".into(),
            arguments: json!({ "path": "app.js", "oldString": old, "newString": new,
                "precondition": { "sha256": digest } }),
            target: AgentToolTargetNative::Local {
                target_id: "local".into(),
                session_id: "terminal".into(),
                cwd: Some(workspace.path().to_string_lossy().to_string()),
            },
            capability_id: "edit".into(),
        };
        let run = |call: &AgentToolCallNative| {
            execute_file_tool_native(FileExecutionContextNative {
                task_id: "edit-task",
                call,
                database: &database,
                credentials: &credentials,
                known_hosts_path: &known_hosts_path,
                checkpoint_root: runtime_root.path(),
                checkpoints: &checkpoints,
                operations: &operations,
            })
        };
        let digest = sha256_hex(original.as_bytes());
        for (old, new, expected) in [
            ("aa", "b", "not unique"), // includes overlapping matches
            ("missing", "b", "not found"),
            ("", "b", "nonempty"),
            ("data", "data", "distinct"),
        ] {
            let error = run(&make_call(old, new, &digest))
                .err()
                .expect("must reject");
            assert!(error.contains(expected), "{error}");
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
        }
        let call = make_call("const data", "const info", &digest);
        let preview =
            preview_file_call_native(&call, &database, &credentials, &known_hosts_path, None)
                .unwrap();
        assert_eq!(preview.tool_name, "edit_file");
        let output = run(&call).unwrap();
        let changed = original.replacen("const data", "const info", 1);
        assert_eq!(fs::read_to_string(&path).unwrap(), changed);
        assert_eq!(output.data["verified"], true);
        assert_eq!(output.data["applied"], true);
        assert!(output.data["checkpointId"].as_str().is_some());
        assert_eq!(
            output.data["files"][0]["afterSha256"],
            sha256_hex(changed.as_bytes())
        );
        assert_eq!(output.data["diff"], preview.diff.unwrap());
        assert!(run(&call)
            .err()
            .unwrap()
            .contains("digest precondition failed"));
        assert_eq!(fs::read_to_string(&path).unwrap(), changed);
        let deletion = make_call("中文", "", &sha256_hex(changed.as_bytes()));
        run(&deletion).unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            changed.replace("中文", "")
        );
    }

    #[test]
    fn edit_file_replace_all_updates_every_occurrence() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime_root.path().join("edit-all.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let path = workspace.path().join("config.toml");
        let original = "host = \"old\"\nbackup = \"old\"\nother = \"keep\"\n";
        fs::write(&path, original).unwrap();
        let digest = sha256_hex(original.as_bytes());
        let call = AgentToolCallNative {
            request_id: "req".into(),
            call_id: "edit-all".into(),
            tool_name: "edit_file".into(),
            arguments: json!({
                "path": "config.toml",
                "oldString": "old",
                "newString": "new",
                "replaceAll": true,
                "precondition": { "sha256": digest }
            }),
            target: AgentToolTargetNative::Local {
                target_id: "local".into(),
                session_id: "terminal".into(),
                cwd: Some(workspace.path().to_string_lossy().to_string()),
            },
            capability_id: "edit".into(),
        };
        let output = execute_file_tool_native(FileExecutionContextNative {
            task_id: "edit-task",
            call: &call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(output.data["applied"], true);
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "host = \"new\"\nbackup = \"new\"\nother = \"keep\"\n"
        );
    }

    #[test]
    fn search_text_supports_bounded_regex_and_rejects_invalid_patterns() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime_root.path().join("regex.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        fs::write(
            workspace.path().join("service_01.log"),
            "INFO started\nERR_404 not found\nERR_500 internal\n",
        )
        .unwrap();
        let run = |args: Value| {
            let call = AgentToolCallNative {
                request_id: "req".into(),
                call_id: "search-regex".into(),
                tool_name: "search_text".into(),
                arguments: args,
                target: AgentToolTargetNative::Local {
                    target_id: "local".into(),
                    session_id: "terminal".into(),
                    cwd: Some(workspace.path().to_string_lossy().to_string()),
                },
                capability_id: "search".into(),
            };
            execute_file_tool_native(FileExecutionContextNative {
                task_id: "search-task",
                call: &call,
                database: &database,
                credentials: &credentials,
                known_hosts_path: &known_hosts_path,
                checkpoint_root: runtime_root.path(),
                checkpoints: &checkpoints,
                operations: &operations,
            })
        };

        let content_out = run(json!({
            "path": ".",
            "query": "err_\\d{3}",
            "mode": "content",
            "regex": true
        }))
        .unwrap();
        assert_eq!(content_out.data["matches"].as_array().unwrap().len(), 2);

        let name_out = run(json!({
            "path": ".",
            "query": "^service_\\d+\\.log$",
            "mode": "fileName",
            "regex": true
        }))
        .unwrap();
        assert_eq!(name_out.data["matches"].as_array().unwrap().len(), 1);

        let invalid = run(json!({
            "path": ".",
            "query": "[unterminated",
            "mode": "content",
            "regex": true
        }))
        .err()
        .expect("invalid regex must fail");
        assert!(invalid.contains("Invalid search_text regex"), "{invalid}");
    }

    #[test]
    fn apply_patch_rejects_noops_and_recovers_with_fresh_file_digests() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime_root.path().join("patch.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let path = workspace.path().join("index.html");
        let original = "<main>before</main>\n";
        fs::write(&path, original).unwrap();
        let run = |patch: &str, sha256: &str, dry_run: bool| {
            let call = AgentToolCallNative {
                request_id: "patch-request".into(),
                call_id: Uuid::new_v4().to_string(),
                tool_name: "apply_patch".into(),
                arguments: json!({
                    "patch": patch,
                    "preconditions": [{ "path": "index.html", "sha256": sha256 }],
                    "dryRun": dry_run,
                }),
                target: AgentToolTargetNative::Local {
                    target_id: "local".into(),
                    session_id: "terminal".into(),
                    cwd: Some(workspace.path().to_string_lossy().to_string()),
                },
                capability_id: "patch".into(),
            };
            execute_file_tool_native(FileExecutionContextNative {
                task_id: "patch-task",
                call: &call,
                database: &database,
                credentials: &credentials,
                known_hosts_path: &known_hosts_path,
                checkpoint_root: runtime_root.path(),
                checkpoints: &checkpoints,
                operations: &operations,
            })
        };
        let original_sha = sha256_hex(original.as_bytes());
        let noops = [
            diffy::create_patch(original, original).to_string(),
            "--- original\n+++ modified\n@@ -1 +1 @@\n <main>before</main>\n".into(),
            "--- original\n+++ modified\n@@ -1 +1 @@\n-<main>before</main>\n+<main>before</main>\n"
                .into(),
        ];
        for noop in noops {
            for dry_run in [false, true] {
                let error = run(&noop, &original_sha, dry_run)
                    .err()
                    .expect("no-op must fail");
                assert!(
                    error.starts_with("apply_patch produces no change"),
                    "{error}"
                );
                assert_eq!(fs::read_to_string(&path).unwrap(), original);
            }
        }
        let malformed = "--- original\n+++ modified\n@@ -1,2 +1 @@\n-old\n+new\n";
        let error = run(malformed, &original_sha, false).err().unwrap();
        assert!(error.starts_with("apply_patch diff is invalid:"));
        assert!(error.contains("standard unified diff"));
        let mismatch = diffy::create_patch("different\n", "new\n").to_string();
        let error = run(&mismatch, &original_sha, false).err().unwrap();
        assert!(error.starts_with("apply_patch diff does not match the file:"));
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        assert!(
            !crate::storage_layout::StorageLayout::new(runtime_root.path())
                .agent_checkpoints_dir()
                .exists()
        );

        let changed = "<main>after</main>\n";
        let patch = diffy::create_patch(original, changed).to_string();
        let preview = run(&patch, &original_sha, true).unwrap();
        assert_eq!(preview.data["applied"], false);
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        let applied = run(&patch, &original_sha, false).unwrap();
        assert_eq!(applied.data["applied"], true);
        assert_eq!(applied.data["verified"], true);
        assert_eq!(applied.data["files"][0]["beforeSha256"], original_sha);
        assert_eq!(
            applied.data["files"][0]["afterSha256"],
            sha256_hex(&fs::read(&path).unwrap())
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), changed);

        let final_content = "<main>after</main>\n<footer>done</footer>\n";
        let next_patch = diffy::create_patch(changed, final_content).to_string();
        let error = run(&next_patch, &original_sha, false).err().unwrap();
        assert!(error.starts_with("apply_patch digest precondition failed"));
        assert!(error.contains("read_file"));
        assert_eq!(fs::read_to_string(&path).unwrap(), changed);
        let current_sha = sha256_hex(&fs::read(&path).unwrap());
        run(&next_patch, &current_sha, false).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), final_content);
    }

    #[test]
    fn write_file_creates_and_replaces_large_utf8_content_with_exact_preconditions() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime_root.path().join("fixture.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let target = AgentToolTargetNative::Local {
            target_id: "local-target".into(),
            session_id: "terminal".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };
        let large_content = format!("<!doctype html>\n{}", "<p>界面内容</p>\n".repeat(3_000));
        assert!(large_content.len() > 32 * 1024);
        let create = AgentToolCallNative {
            request_id: "request".into(),
            call_id: "create".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "cool-css-effect.html",
                "content": large_content,
                "precondition": { "mustNotExist": true }
            }),
            target: target.clone(),
            capability_id: "capability".into(),
        };
        // Malformed preconditions must still reject before writing.
        for precondition in [
            json!({}),
            json!({ "mustNotExist": false }),
            json!({ "mustNotExist": "false" }),
        ] {
            let mut rejected = create.clone();
            rejected.arguments["precondition"] = precondition;
            let error = execute_file_tool_native(FileExecutionContextNative {
                task_id: "task",
                call: &rejected,
                database: &database,
                credentials: &credentials,
                known_hosts_path: &known_hosts_path,
                checkpoint_root: runtime_root.path(),
                checkpoints: &checkpoints,
                operations: &operations,
            })
            .err()
            .expect("invalid precondition must reject before writing");
            assert!(error.contains("precondition"));
            assert!(!workspace.path().join("cool-css-effect.html").exists());
        }
        // Omitting precondition defaults safely to mustNotExist=true for creating new files.
        let mut omitted_create = create.clone();
        omitted_create
            .arguments
            .as_object_mut()
            .unwrap()
            .remove("precondition");
        let created = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &omitted_create,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        let path = workspace.path().join("cool-css-effect.html");
        let before = fs::read(&path).unwrap();
        assert_eq!(
            created.data["path"],
            crate::portable_local_path(&fs::canonicalize(&path).unwrap())
        );
        assert_eq!(
            fs::read(created.data["path"].as_str().unwrap()).unwrap(),
            before
        );
        assert_eq!(
            before.len(),
            create.arguments["content"].as_str().unwrap().len()
        );
        assert_eq!(created.data["operation"], "create");
        assert_eq!(created.data["verified"], true);

        let replace = AgentToolCallNative {
            request_id: "request".into(),
            call_id: "replace".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "cool-css-effect.html",
                "content": "replacement",
                "precondition": { "sha256": sha256_hex(&before) }
            }),
            target: target.clone(),
            capability_id: "capability".into(),
        };
        let replaced = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &replace,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "replacement");
        assert_eq!(replaced.data["operation"], "replace");
        assert_eq!(replaced.data["beforeSha256"], sha256_hex(&before));
        assert!(replaced.data.get("diff").is_none());

        let stale = AgentToolCallNative {
            request_id: "request".into(),
            call_id: "stale".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "cool-css-effect.html",
                "content": "stale overwrite",
                "precondition": { "sha256": "0".repeat(64) }
            }),
            target: target.clone(),
            capability_id: "capability".into(),
        };
        let error = match execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &stale,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        }) {
            Ok(_) => panic!("stale digest unexpectedly replaced an existing file"),
            Err(error) => error,
        };
        assert!(error.starts_with("write_file digest precondition failed"));
        assert!(error.contains(&"0".repeat(64)));
        assert!(error.contains(&sha256_hex(b"replacement")));
        assert_eq!(fs::read_to_string(&path).unwrap(), "replacement");

        let empty_create = AgentToolCallNative {
            request_id: "request".into(),
            call_id: "empty-create".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "empty.txt",
                "content": "",
                "precondition": { "mustNotExist": true }
            }),
            target: target.clone(),
            capability_id: "capability".into(),
        };
        let empty_created = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &empty_create,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(empty_created.data["written"], true);
        assert_eq!(empty_created.data["byteLength"], 0);
        assert_eq!(fs::read(workspace.path().join("empty.txt")).unwrap(), b"");

        let conflict = AgentToolCallNative {
            request_id: "request".into(),
            call_id: "conflict".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "cool-css-effect.html",
                "content": "must not overwrite",
                "precondition": { "mustNotExist": true }
            }),
            target: target.clone(),
            capability_id: "capability".into(),
        };
        let error = match execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &conflict,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        }) {
            Ok(_) => panic!("mustNotExist unexpectedly replaced an existing file"),
            Err(error) => error,
        };
        assert!(error.starts_with("write_file destination already exists"));
        assert!(error.contains("read_file"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "replacement");

        // Omitting precondition on an existing file must also refuse to overwrite it.
        let omitted_conflict = AgentToolCallNative {
            request_id: "request".into(),
            call_id: "omitted-conflict".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "cool-css-effect.html",
                "content": "must not overwrite without digest"
            }),
            target: target.clone(),
            capability_id: "capability".into(),
        };
        let omitted_error = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &omitted_conflict,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .err()
        .expect("omitted precondition must not overwrite an existing file");
        assert!(omitted_error.starts_with("write_file destination already exists"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "replacement");

        // String-valued mustNotExist="true" succeeds for a brand-new file and still refuses existing files.
        let string_true_create = AgentToolCallNative {
            request_id: "request".into(),
            call_id: "string-true-create".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "string-true.txt",
                "content": "hello",
                "precondition": { "mustNotExist": "true" }
            }),
            target: target.clone(),
            capability_id: "capability".into(),
        };
        let string_true_created = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &string_true_create,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(string_true_created.data["operation"], "create");
        assert_eq!(
            fs::read_to_string(workspace.path().join("string-true.txt")).unwrap(),
            "hello"
        );
        let string_true_conflict = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &string_true_create,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .err()
        .expect("string mustNotExist must not overwrite an existing file");
        assert!(string_true_conflict.starts_with("write_file destination already exists"));

        let truncate = AgentToolCallNative {
            request_id: "request".into(),
            call_id: "truncate".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "cool-css-effect.html",
                "content": "",
                "precondition": { "sha256": sha256_hex(b"replacement") }
            }),
            target,
            capability_id: "capability".into(),
        };
        let truncated = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &truncate,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(truncated.data["operation"], "replace");
        assert_eq!(truncated.data["byteLength"], 0);
        assert_eq!(fs::read(path).unwrap(), b"");
    }

    #[test]
    fn preview_and_restore_file_checkpoint_reverts_modified_file_and_marks_restored() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime_root.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();

        let file_path = workspace.path().join("nginx.conf");
        fs::write(&file_path, "worker_processes 1;\n").unwrap();
        let target = AgentToolTargetNative::Local {
            target_id: "local-1".into(),
            session_id: "term-1".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };
        let write_call = AgentToolCallNative {
            request_id: "req-1".into(),
            call_id: "call-1".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "nginx.conf",
                "content": "worker_processes 4;\n",
                "precondition": { "sha256": sha256_hex(b"worker_processes 1;\n") }
            }),
            target: target.clone(),
            capability_id: "cap-1".into(),
        };
        let written = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-rb",
            call: &write_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        let checkpoint_id = written.data["checkpointId"].as_str().unwrap().to_string();
        assert_eq!(
            fs::read_to_string(&file_path).unwrap(),
            "worker_processes 4;\n"
        );

        let preview = preview_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-rb",
            &checkpoint_id,
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
        )
        .unwrap();
        assert!(preview.existed_before);
        assert!(preview.current_exists);
        assert!(!preview.unchanged);
        assert!(!preview.modified_after_agent);
        assert!(!preview.is_binary);
        assert!(preview.unified_diff.contains("-worker_processes 4;"));
        assert!(preview.unified_diff.contains("+worker_processes 1;"));

        // Simulate a manual edit after the Agent wrote the file.
        fs::write(&file_path, "worker_processes 8;\n").unwrap();
        let conflict_preview = preview_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-rb",
            &checkpoint_id,
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
        )
        .unwrap();
        assert!(conflict_preview.modified_after_agent);

        let conflict_err = restore_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-rb",
            &checkpoint_id,
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            false,
        )
        .unwrap_err();
        assert!(conflict_err.starts_with("CHECKPOINT_MANUAL_EDIT_CONFLICT"));

        let restored = restore_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-rb",
            &checkpoint_id,
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            true,
        )
        .unwrap();
        assert_eq!(restored.action, "restored");
        assert!(restored.checkpoint.restored_at_unix_ms.is_some());
        assert_eq!(
            fs::read_to_string(&file_path).unwrap(),
            "worker_processes 1;\n"
        );

        let second = restore_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-rb",
            &checkpoint_id,
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            false,
        )
        .unwrap();
        assert_eq!(second.action, "unchanged");

        // Batch rollback across two files, including conflict reporting when allow_conflict_overwrite=false.
        let file_b = workspace.path().join("upstream.conf");
        fs::write(&file_b, "server 10.0.0.1;\n").unwrap();
        let write_a2 = AgentToolCallNative {
            request_id: "req-2".into(),
            call_id: "call-write-a2".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "nginx.conf",
                "content": "worker_processes 2;\n",
                "precondition": { "sha256": sha256_hex(b"worker_processes 1;\n") }
            }),
            target: target.clone(),
            capability_id: "cap-2".into(),
        };
        let write_b = AgentToolCallNative {
            request_id: "req-3".into(),
            call_id: "call-write-b".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "upstream.conf",
                "content": "server 10.0.0.2;\n",
                "precondition": { "sha256": sha256_hex(b"server 10.0.0.1;\n") }
            }),
            target: target.clone(),
            capability_id: "cap-3".into(),
        };
        let cp_a2 = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-rb",
            call: &write_a2,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap()
        .data["checkpointId"]
            .as_str()
            .unwrap()
            .to_string();
        let cp_b = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-rb",
            call: &write_b,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap()
        .data["checkpointId"]
            .as_str()
            .unwrap()
            .to_string();
        fs::write(&file_b, "server 10.0.0.99;\n").unwrap();

        let batch_first = restore_file_checkpoints_batch_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-rb",
            &[cp_a2.clone(), cp_b.clone()],
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            false,
        )
        .unwrap();
        assert_eq!(batch_first.restored.len(), 1);
        assert_eq!(batch_first.conflicts, vec![cp_b.clone()]);
        assert!(batch_first.failed.is_empty());
        assert_eq!(
            fs::read_to_string(&file_path).unwrap(),
            "worker_processes 1;\n"
        );

        let batch_force = restore_file_checkpoints_batch_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-rb",
            &[cp_b],
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            true,
        )
        .unwrap();
        assert_eq!(batch_force.restored.len(), 1);
        assert!(batch_force.conflicts.is_empty());
        assert_eq!(fs::read_to_string(&file_b).unwrap(), "server 10.0.0.1;\n");
    }

    #[test]
    fn batch_checkpoint_rollback_handles_multi_edit_chain_and_validates_target_match() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let file_path = workspace.path().join("multi.conf");
        fs::write(&file_path, "v0\n").unwrap();

        let target = AgentToolTargetNative::Local {
            target_id: "local-multi".into(),
            session_id: "term-multi".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let database = Database::open(&runtime_root.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");

        let write_v1 = AgentToolCallNative {
            request_id: "req-1".into(),
            call_id: "call-1".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "multi.conf",
                "content": "v1\n",
                "precondition": { "sha256": sha256_hex(b"v0\n") }
            }),
            target: target.clone(),
            capability_id: "cap-1".into(),
        };
        let cp1 = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-multi",
            call: &write_v1,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap()
        .data["checkpointId"]
            .as_str()
            .unwrap()
            .to_string();

        let write_v2 = AgentToolCallNative {
            request_id: "req-2".into(),
            call_id: "call-2".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "multi.conf",
                "content": "v2\n",
                "precondition": { "sha256": sha256_hex(b"v1\n") }
            }),
            target: target.clone(),
            capability_id: "cap-1".into(),
        };
        let cp2 = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-multi",
            call: &write_v2,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap()
        .data["checkpointId"]
            .as_str()
            .unwrap()
            .to_string();

        // Target mismatch is rejected on both preview and restore.
        let wrong_target = AgentToolTargetNative::Remote {
            target_id: "remote-other".into(),
            session_id: "term-remote".into(),
            profile_id: Some("conn-1".into()),
            host: "127.0.0.1".into(),
            port: 22,
            username: "root".into(),
            root_path: Some("/tmp".into()),
            local_root: None,
        };
        assert!(preview_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-multi",
            &cp1,
            &wrong_target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
        )
        .unwrap_err()
        .starts_with("CHECKPOINT_TARGET_MISMATCH"));
        assert!(restore_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-multi",
            &cp1,
            &wrong_target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            true,
        )
        .unwrap_err()
        .starts_with("CHECKPOINT_TARGET_MISMATCH"));

        // Passing newest-first (as `list_for_task` returns) restores to v0 without
        // false conflict and marks both checkpoints restored.
        let batch = restore_file_checkpoints_batch_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-multi",
            &[cp2.clone(), cp1.clone()],
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            false,
        )
        .unwrap();
        assert_eq!(batch.restored.len(), 1);
        assert!(batch.conflicts.is_empty());
        assert!(batch.failed.is_empty());
        assert_eq!(fs::read_to_string(&file_path).unwrap(), "v0\n");

        let listed = checkpoints
            .list_for_task(runtime_root.path(), "task-multi")
            .unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().all(|item| item.restored_at_unix_ms.is_some()));
    }

    #[test]
    fn scratch_target_writes_and_edits_do_not_create_user_file_checkpoints() {
        let scratch_dir = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime_root.path().join("test.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let target = AgentToolTargetNative::Local {
            target_id: "scratch-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                .into(),
            session_id: "term-1".into(),
            cwd: Some(scratch_dir.path().to_string_lossy().to_string()),
        };

        let write_call = AgentToolCallNative {
            request_id: "req-scratch-1".into(),
            call_id: "call-scratch-1".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "probe.sh",
                "content": "echo v1\n",
                "precondition": { "mustNotExist": true }
            }),
            target: target.clone(),
            capability_id: "cap-1".into(),
        };
        let written = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-scratch",
            call: &write_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert!(written.data.get("checkpointId").is_none());
        let written_sha = written.data["afterSha256"].as_str().unwrap().to_string();

        let edit_call = AgentToolCallNative {
            request_id: "req-scratch-2".into(),
            call_id: "call-scratch-2".into(),
            tool_name: "edit_file".into(),
            arguments: json!({
                "path": "probe.sh",
                "oldString": "v1",
                "newString": "v2",
                "precondition": { "sha256": written_sha }
            }),
            target,
            capability_id: "cap-2".into(),
        };
        let edited = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-scratch",
            call: &edit_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert!(edited.data.get("checkpointId").is_none());
        assert_eq!(
            fs::read_to_string(scratch_dir.path().join("probe.sh")).unwrap(),
            "echo v2\n"
        );
        assert!(checkpoints
            .list_for_task(runtime_root.path(), "task-scratch")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn concurrent_checkpoint_previews_for_same_checkpoint_do_not_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let workspace = fs::canonicalize(&workspace).unwrap();
        let file = workspace.join("note.txt");
        fs::write(&file, "before\n").unwrap();
        let database = Database::open(&dir.path().join("preview.sqlite")).unwrap();
        let credentials = CredentialManager::new();
        let known_hosts_path = dir.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let target = AgentToolTargetNative::Local {
            target_id: "local-preview".into(),
            session_id: "terminal-preview".into(),
            cwd: Some(workspace.to_string_lossy().to_string()),
        };
        let checkpoint = checkpoints
            .create(
                dir.path(),
                "task-preview",
                "local-preview",
                CheckpointTargetKindNative::Local,
                &file.to_string_lossy(),
                Some(b"before\n"),
                CheckpointOriginalMetadataNative::default(),
            )
            .unwrap();
        fs::write(&file, "after\n").unwrap();

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let barrier = std::sync::Arc::clone(&barrier);
            let root = dir.path().to_path_buf();
            let checkpoints = checkpoints.clone();
            let operations = operations.clone();
            let target = target.clone();
            let database = database.clone();
            let credentials = credentials.clone();
            let known_hosts_path = known_hosts_path.clone();
            let checkpoint_id = checkpoint.checkpoint_id.clone();
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                preview_file_checkpoint_native(
                    &root,
                    &checkpoints,
                    &operations,
                    "task-preview",
                    &checkpoint_id,
                    &target,
                    &database,
                    &credentials,
                    &known_hosts_path,
                    None,
                )
            }));
        }
        for handle in handles {
            let preview = handle.join().unwrap().unwrap();
            assert_eq!(preview.checkpoint_id, checkpoint.checkpoint_id);
            assert!(!preview.unchanged);
        }
    }

    #[test]
    fn reconnected_target_and_remote_download_checkpoints_can_preview_and_restore() {
        let workspace = tempfile::tempdir().unwrap();
        let other_workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let file_path = workspace.path().join("reconnected.conf");
        fs::write(&file_path, "before\n").unwrap();

        let original_target = AgentToolTargetNative::Local {
            target_id: "terminal-old".into(),
            session_id: "old".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };
        let reconnected_target = AgentToolTargetNative::Local {
            target_id: "terminal-new".into(),
            session_id: "new".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };
        let different_root_target = AgentToolTargetNative::Local {
            target_id: "terminal-other".into(),
            session_id: "other".into(),
            cwd: Some(other_workspace.path().to_string_lossy().to_string()),
        };

        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let database = Database::open(&runtime_root.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");

        let write_call = AgentToolCallNative {
            request_id: "req-reconnect".into(),
            call_id: "call-reconnect".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "reconnected.conf",
                "content": "after\n",
                "precondition": { "sha256": sha256_hex(b"before\n") }
            }),
            target: original_target,
            capability_id: "cap-1".into(),
        };
        let cp_id = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-reconnect",
            call: &write_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap()
        .data["checkpointId"]
            .as_str()
            .unwrap()
            .to_string();

        // Different root must still be rejected.
        assert!(preview_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-reconnect",
            &cp_id,
            &different_root_target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
        )
        .unwrap_err()
        .starts_with("CHECKPOINT_TARGET_MISMATCH"));

        // Reconnected terminal with same frozen root succeeds on preview & restore.
        let preview = preview_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-reconnect",
            &cp_id,
            &reconnected_target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
        )
        .unwrap();
        assert!(!preview.unchanged);
        assert!(!preview.modified_after_agent);

        let restored = restore_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-reconnect",
            &cp_id,
            &reconnected_target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            false,
        )
        .unwrap();
        assert_eq!(restored.action, "restored");
        assert_eq!(fs::read_to_string(&file_path).unwrap(), "before\n");

        // Remote target with local_root supports local download checkpoints.
        let canonical_workspace = fs::canonicalize(workspace.path()).unwrap();
        let downloaded = canonical_workspace.join("downloaded.txt");
        fs::write(&downloaded, "downloaded-content\n").unwrap();
        let remote_target = AgentToolTargetNative::Remote {
            target_id: "terminal-ssh-1".into(),
            session_id: "ssh-1".into(),
            profile_id: Some("profile-1".into()),
            host: "10.0.0.1".into(),
            port: 22,
            username: "deploy".into(),
            root_path: Some("/srv/app".into()),
            local_root: Some(workspace.path().to_string_lossy().to_string()),
        };
        let remote_reconnected = AgentToolTargetNative::Remote {
            target_id: "terminal-ssh-2".into(),
            session_id: "ssh-2".into(),
            profile_id: Some("profile-1".into()),
            host: "10.0.0.1".into(),
            port: 22,
            username: "deploy".into(),
            root_path: Some("/srv/app".into()),
            local_root: Some(workspace.path().to_string_lossy().to_string()),
        };
        let dl_cp = checkpoints
            .create(
                runtime_root.path(),
                "task-download",
                "terminal-ssh-1",
                CheckpointTargetKindNative::Local,
                &downloaded.to_string_lossy(),
                Some(b"old-local\n"),
                CheckpointOriginalMetadataNative {
                    target_scope: checkpoint_target_scope(&remote_target),
                    ..Default::default()
                },
            )
            .unwrap();
        checkpoints
            .record_post_write_sha256(
                runtime_root.path(),
                "task-download",
                &dl_cp.checkpoint_id,
                &sha256_hex(b"downloaded-content\n"),
            )
            .unwrap();

        let dl_preview = preview_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-download",
            &dl_cp.checkpoint_id,
            &remote_reconnected,
            &database,
            &credentials,
            &known_hosts_path,
            None,
        )
        .unwrap();
        assert!(!dl_preview.unchanged);
        assert!(!dl_preview.modified_after_agent);

        let dl_restored = restore_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-download",
            &dl_cp.checkpoint_id,
            &remote_reconnected,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            false,
        )
        .unwrap();
        assert_eq!(dl_restored.action, "restored");
        assert_eq!(fs::read_to_string(&downloaded).unwrap(), "old-local\n");
    }

    #[test]
    fn single_and_batch_multi_edit_rollback_avoid_false_conflicts_and_mark_chain_restored() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let file_a = workspace.path().join("single-chain.conf");
        let file_b = workspace.path().join("batch-conflict-chain.conf");
        fs::write(&file_a, "v0\n").unwrap();
        fs::write(&file_b, "b0\n").unwrap();

        let target = AgentToolTargetNative::Local {
            target_id: "local-chain".into(),
            session_id: "term-chain".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let database = Database::open(&runtime_root.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");

        let write_step = |task_id: &str, call_id: &str, path: &str, before: &[u8], after: &str| {
            let call = AgentToolCallNative {
                request_id: format!("req-{call_id}"),
                call_id: call_id.into(),
                tool_name: "write_file".into(),
                arguments: json!({
                    "path": path,
                    "content": after,
                    "precondition": { "sha256": sha256_hex(before) }
                }),
                target: target.clone(),
                capability_id: "cap-1".into(),
            };
            execute_file_tool_native(FileExecutionContextNative {
                task_id,
                call: &call,
                database: &database,
                credentials: &credentials,
                known_hosts_path: &known_hosts_path,
                checkpoint_root: runtime_root.path(),
                checkpoints: &checkpoints,
                operations: &operations,
            })
            .unwrap()
            .data["checkpointId"]
                .as_str()
                .unwrap()
                .to_string()
        };

        // 1. Single preview/restore on older cp1 does not falsely report manual conflict.
        let a_cp1 = write_step(
            "task-single-chain",
            "a1",
            "single-chain.conf",
            b"v0\n",
            "v1\n",
        );
        let a_cp2 = write_step(
            "task-single-chain",
            "a2",
            "single-chain.conf",
            b"v1\n",
            "v2\n",
        );
        let preview_a1 = preview_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-single-chain",
            &a_cp1,
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
        )
        .unwrap();
        assert!(!preview_a1.modified_after_agent);

        let restored_a1 = restore_file_checkpoint_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-single-chain",
            &a_cp1,
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            false,
        )
        .unwrap();
        assert_eq!(restored_a1.action, "restored");
        assert_eq!(fs::read_to_string(&file_a).unwrap(), "v0\n");
        let listed_a = checkpoints
            .list_for_task(runtime_root.path(), "task-single-chain")
            .unwrap();
        assert_eq!(listed_a.len(), 2);
        assert!(listed_a
            .iter()
            .any(|c| c.checkpoint_id == a_cp2 && c.restored_at_unix_ms.is_some()));

        // 2. Batch conflict retry passing only result.conflicts still marks entire chain restored.
        let b_cp1 = write_step(
            "task-batch-chain",
            "b1",
            "batch-conflict-chain.conf",
            b"b0\n",
            "b1\n",
        );
        let b_cp2 = write_step(
            "task-batch-chain",
            "b2",
            "batch-conflict-chain.conf",
            b"b1\n",
            "b2\n",
        );
        fs::write(&file_b, "manual-edit\n").unwrap();

        let first = restore_file_checkpoints_batch_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-batch-chain",
            &[b_cp2.clone(), b_cp1.clone()],
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            false,
        )
        .unwrap();
        assert_eq!(first.conflicts, vec![b_cp1.clone()]);
        assert!(first.restored.is_empty());

        let forced = restore_file_checkpoints_batch_native(
            runtime_root.path(),
            &checkpoints,
            &operations,
            "task-batch-chain",
            &first.conflicts,
            &target,
            &database,
            &credentials,
            &known_hosts_path,
            None,
            true,
        )
        .unwrap();
        assert_eq!(forced.restored.len(), 1);
        assert!(forced.conflicts.is_empty());
        assert_eq!(fs::read_to_string(&file_b).unwrap(), "b0\n");
        let listed_b = checkpoints
            .list_for_task(runtime_root.path(), "task-batch-chain")
            .unwrap();
        assert_eq!(listed_b.len(), 2);
        assert!(listed_b.iter().all(|c| c.restored_at_unix_ms.is_some()));
        assert!(listed_b.iter().any(|c| c.checkpoint_id == b_cp2));
    }

    #[cfg(unix)]
    #[test]
    fn failed_write_discards_orphan_checkpoint() {
        use std::os::unix::fs::PermissionsExt;

        let workspace = tempfile::tempdir().unwrap();
        let locked_dir = workspace.path().join("readonly-dir");
        fs::create_dir_all(&locked_dir).unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let file_path = locked_dir.join("fail.conf");
        fs::write(&file_path, "v0\n").unwrap();
        // Make the parent directory read-only so preview and checkpoint creation
        // succeed, while atomic temp-file creation during write_target_file fails.
        fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o555)).unwrap();

        let target = AgentToolTargetNative::Local {
            target_id: "local-fail".into(),
            session_id: "term-fail".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let database = Database::open(&runtime_root.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");

        let call = AgentToolCallNative {
            request_id: "req-fail".into(),
            call_id: "call-fail".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "readonly-dir/fail.conf",
                "content": "v1\n",
                "precondition": { "sha256": sha256_hex(b"v0\n") }
            }),
            target,
            capability_id: "cap-1".into(),
        };
        let result = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-fail",
            call: &call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        });
        // Restore permissions so tempdir cleanup succeeds even if assertions fail.
        let _ = fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o755));

        assert!(result.is_err());
        assert_eq!(fs::read_to_string(&file_path).unwrap(), "v0\n");
        assert!(checkpoints
            .list_for_task(runtime_root.path(), "task-fail")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn write_file_creates_missing_nested_parent_directories_safely() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime_root.path().join("state.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let canonical_root = canonical_local_root(workspace.path()).unwrap();
        let target = AgentToolTargetNative::Local {
            target_id: "local-nested".into(),
            session_id: "session-nested".into(),
            cwd: Some(canonical_root.to_string_lossy().into_owned()),
        };

        // Preview with relative nested path succeeds without creating directories yet.
        let rel_call = AgentToolCallNative {
            request_id: "req-rel".into(),
            call_id: "call-rel".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "src/nested/store.js",
                "content": "module.exports = {};\n",
                "precondition": { "mustNotExist": true }
            }),
            target: target.clone(),
            capability_id: "cap-1".into(),
        };
        let preview =
            preview_file_call_native(&rel_call, &database, &credentials, &known_hosts_path, None)
                .unwrap();
        assert!(preview.summary.starts_with("Create "));
        assert!(!canonical_root.join("src").exists());

        let created = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-nested",
            call: &rel_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(created.data["written"], true);
        assert_eq!(
            fs::read_to_string(canonical_root.join("src/nested/store.js")).unwrap(),
            "module.exports = {};\n"
        );

        // Absolute path inside canonical root with missing nested parents also succeeds.
        let abs_dest = canonical_root.join("test/unit/smoke.js");
        let abs_call = AgentToolCallNative {
            request_id: "req-abs".into(),
            call_id: "call-abs".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": abs_dest.to_string_lossy(),
                "content": "console.log('ok');\n",
                "precondition": { "mustNotExist": true }
            }),
            target: target.clone(),
            capability_id: "cap-1".into(),
        };
        let abs_created = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-nested",
            call: &abs_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(abs_created.data["written"], true);
        assert_eq!(
            fs::read_to_string(&abs_dest).unwrap(),
            "console.log('ok');\n"
        );

        // Relative path containing `.` segments (e.g. `./sub/./file.js`) also succeeds.
        let dot_call = AgentToolCallNative {
            request_id: "req-dot".into(),
            call_id: "call-dot".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "./dot-dir/./nested/index.js",
                "content": "module.exports = 42;\n",
                "precondition": { "mustNotExist": true }
            }),
            target: target.clone(),
            capability_id: "cap-1".into(),
        };
        let dot_created = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-nested",
            call: &dot_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(dot_created.data["written"], true);
        assert_eq!(
            fs::read_to_string(canonical_root.join("dot-dir/nested/index.js")).unwrap(),
            "module.exports = 42;\n"
        );

        // Regular file acting as a parent segment is rejected.
        fs::write(canonical_root.join("blocker"), "not a dir").unwrap();
        let file_parent_call = AgentToolCallNative {
            request_id: "req-file-parent".into(),
            call_id: "call-file-parent".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "blocker/child.txt",
                "content": "nope",
                "precondition": { "mustNotExist": true }
            }),
            target: target.clone(),
            capability_id: "cap-1".into(),
        };
        let err = preview_file_call_native(
            &file_parent_call,
            &database,
            &credentials,
            &known_hosts_path,
            None,
        )
        .unwrap_err();
        assert!(err.contains("not a directory"));

        // Missing directory outside the frozen root is still rejected.
        let outside = tempfile::tempdir().unwrap();
        let outside_dest = canonical_local_root(outside.path())
            .unwrap()
            .join("missing/escape.txt");
        let escape_call = AgentToolCallNative {
            request_id: "req-escape".into(),
            call_id: "call-escape".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": outside_dest.to_string_lossy(),
                "content": "escape",
                "precondition": { "mustNotExist": true }
            }),
            target,
            capability_id: "cap-1".into(),
        };
        let escape_err = preview_file_call_native(
            &escape_call,
            &database,
            &credentials,
            &known_hosts_path,
            None,
        )
        .unwrap_err();
        assert!(escape_err.contains("escapes the frozen root"));
    }

    #[test]
    fn effective_remote_permissions_prefers_masked_checkpoint_mode() {
        assert_eq!(
            effective_remote_permissions(Some(0o100600), Some(0o100644)),
            Some(0o600)
        );
        assert_eq!(
            effective_remote_permissions(Some(0o104755), None),
            Some(0o4755)
        );
        assert_eq!(
            effective_remote_permissions(None, Some(0o100644)),
            Some(0o100644)
        );
        assert_eq!(effective_remote_permissions(None, None), None);
    }

    #[test]
    fn managed_sandbox_root_enforces_platform_layout_boundaries() {
        let data = tempfile::tempdir().unwrap();
        let hex32 = "0123456789abcdef0123456789abcdef";
        let layout = crate::storage_layout::StorageLayout::new(data.path());
        let anchor = layout.sandboxes_dir().join(hex32);
        let mac_workspace = anchor.join("workspace");
        let unrelated = data.path().join("other").join(hex32);
        fs::create_dir_all(&mac_workspace).unwrap();
        fs::create_dir_all(&unrelated).unwrap();

        let local_target = |cwd: &Path| AgentToolTargetNative::Local {
            target_id: "local-1".into(),
            session_id: "session-1".into(),
            cwd: Some(cwd.to_string_lossy().into_owned()),
        };

        assert!(managed_sandbox_root(data.path(), &local_target(&unrelated)).is_none());

        #[cfg(windows)]
        {
            assert_eq!(
                managed_sandbox_root(data.path(), &local_target(&anchor)),
                Some(fs::canonicalize(&anchor).unwrap())
            );
            assert!(managed_sandbox_root(data.path(), &local_target(&mac_workspace)).is_none());
        }

        #[cfg(not(windows))]
        {
            assert_eq!(
                managed_sandbox_root(data.path(), &local_target(&mac_workspace)),
                Some(fs::canonicalize(&mac_workspace).unwrap())
            );
            assert!(managed_sandbox_root(data.path(), &local_target(&anchor)).is_none());
        }
    }

    #[test]
    fn inspect_rewind_file_changes_aggregates_edits_and_detects_conflicts() {
        let workspace = tempfile::tempdir().unwrap();
        let checkpoint_root = tempfile::tempdir().unwrap();
        let db_dir = tempfile::tempdir().unwrap();
        let db_path = db_dir.path().join("test.db");
        let database = Database::open(&db_path).unwrap();
        let credentials = CredentialManager::new();
        let known_hosts = db_dir.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();

        let multi_path = workspace.path().join("multi.txt");
        let new_path = workspace.path().join("created.txt");
        let conflict_path = workspace.path().join("conflict.txt");
        fs::write(&multi_path, "v0").unwrap();
        fs::write(&conflict_path, "c0").unwrap();

        let multi_canonical = fs::canonicalize(&multi_path).unwrap();
        let new_canonical = fs::canonicalize(workspace.path())
            .unwrap()
            .join("created.txt");
        let conflict_canonical = fs::canonicalize(&conflict_path).unwrap();
        let multi_str = multi_canonical.to_string_lossy().to_string();
        let new_str = new_canonical.to_string_lossy().to_string();
        let conflict_str = conflict_canonical.to_string_lossy().to_string();
        let expected_multi_path = if cfg!(windows) {
            crate::portable_local_path(&multi_canonical)
        } else {
            multi_str.clone()
        };
        let expected_new_path = if cfg!(windows) {
            crate::portable_local_path(&new_canonical)
        } else {
            new_str.clone()
        };
        let expected_conflict_path = if cfg!(windows) {
            crate::portable_local_path(&conflict_canonical)
        } else {
            conflict_str.clone()
        };
        let target = AgentToolTargetNative::Local {
            target_id: "local-1".into(),
            session_id: "sess-1".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };

        let meta = CheckpointOriginalMetadataNative {
            target_scope: Some(CheckpointTargetScopeNative::Local {
                cwd: Some(workspace.path().to_string_lossy().to_string()),
            }),
            ..Default::default()
        };
        let cp_multi_1 = checkpoints
            .create(
                checkpoint_root.path(),
                "task-1",
                "local-1",
                CheckpointTargetKindNative::Local,
                &multi_str,
                Some(b"v0"),
                meta.clone(),
            )
            .unwrap();
        checkpoints
            .record_post_write_sha256(
                checkpoint_root.path(),
                "task-1",
                &cp_multi_1.checkpoint_id,
                &sha256_hex(b"v1"),
            )
            .unwrap();
        let cp_multi_2 = checkpoints
            .create(
                checkpoint_root.path(),
                "task-1",
                "local-1",
                CheckpointTargetKindNative::Local,
                &multi_str,
                Some(b"v1"),
                meta.clone(),
            )
            .unwrap();
        fs::write(&multi_path, "v2").unwrap();
        checkpoints
            .record_post_write_sha256(
                checkpoint_root.path(),
                "task-1",
                &cp_multi_2.checkpoint_id,
                &sha256_hex(b"v2"),
            )
            .unwrap();

        let cp_new = checkpoints
            .create(
                checkpoint_root.path(),
                "task-1",
                "local-1",
                CheckpointTargetKindNative::Local,
                &new_str,
                None,
                meta.clone(),
            )
            .unwrap();
        fs::write(&new_path, "hello").unwrap();
        checkpoints
            .record_post_write_sha256(
                checkpoint_root.path(),
                "task-1",
                &cp_new.checkpoint_id,
                &sha256_hex(b"hello"),
            )
            .unwrap();

        let cp_conflict = checkpoints
            .create(
                checkpoint_root.path(),
                "task-1",
                "local-1",
                CheckpointTargetKindNative::Local,
                &conflict_str,
                Some(b"c0"),
                meta,
            )
            .unwrap();
        checkpoints
            .record_post_write_sha256(
                checkpoint_root.path(),
                "task-1",
                &cp_conflict.checkpoint_id,
                &sha256_hex(b"c1"),
            )
            .unwrap();
        // Simulate external manual modification after agent write.
        fs::write(&conflict_path, "external-edit").unwrap();

        let ids = vec![
            cp_multi_1.checkpoint_id.clone(),
            cp_multi_2.checkpoint_id.clone(),
            cp_new.checkpoint_id.clone(),
            cp_conflict.checkpoint_id.clone(),
        ];
        let inspection = inspect_rewind_file_changes_native(
            checkpoint_root.path(),
            &checkpoints,
            &operations,
            "task-1",
            &ids,
            &target,
            &database,
            &credentials,
            &known_hosts,
            None,
            true,
        )
        .unwrap();
        assert_eq!(inspection.file_changes.len(), 3);
        let multi = inspection
            .file_changes
            .iter()
            .find(|c| c.target_path == expected_multi_path)
            .unwrap();
        assert_eq!(multi.checkpoint_id, cp_multi_1.checkpoint_id);
        assert_eq!(multi.edit_count, 2);
        assert!(multi.original_exists);
        assert!(!multi.has_conflict);

        let created = inspection
            .file_changes
            .iter()
            .find(|c| c.target_path == expected_new_path)
            .unwrap();
        assert!(!created.original_exists);
        assert!(!created.has_conflict);

        let conflicted = inspection
            .file_changes
            .iter()
            .find(|c| c.target_path == expected_conflict_path)
            .unwrap();
        assert!(conflicted.has_conflict);
    }

    #[test]
    fn write_and_patch_checkpoints_expose_clean_local_paths_and_restore_end_to_end() {
        let workspace = tempfile::tempdir().unwrap();
        let checkpoint_root = tempfile::tempdir().unwrap();
        let db_dir = tempfile::tempdir().unwrap();
        let database = Database::open(&db_dir.path().join("test.db")).unwrap();
        let credentials = CredentialManager::new();
        let known_hosts = db_dir.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();

        let file_path = workspace.path().join("index.html");
        fs::write(&file_path, "<h1>before</h1>\n").unwrap();
        let canonical_file = fs::canonicalize(&file_path).unwrap();
        let expected_path = if cfg!(windows) {
            crate::portable_local_path(&canonical_file)
        } else {
            canonical_file.to_string_lossy().to_string()
        };
        let target = AgentToolTargetNative::Local {
            target_id: "local-win".into(),
            session_id: "sess-win".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };

        let patch_call = AgentToolCallNative {
            request_id: "req-patch".into(),
            call_id: "call-patch".into(),
            tool_name: "edit_file".into(),
            arguments: json!({
                "path": "index.html",
                "oldString": "<h1>before</h1>",
                "newString": "<h1>after</h1>",
                "precondition": { "sha256": sha256_hex(b"<h1>before</h1>\n") }
            }),
            target: target.clone(),
            capability_id: "edit".into(),
        };
        let call_preview =
            preview_file_call_native(&patch_call, &database, &credentials, &known_hosts, None)
                .unwrap();
        assert_eq!(call_preview.path.as_deref(), Some(expected_path.as_str()));
        assert!(!call_preview.summary.contains(r"\\?\"));

        let list_call = AgentToolCallNative {
            request_id: "req-list".into(),
            call_id: "call-list".into(),
            tool_name: "list_directory".into(),
            arguments: json!({ "path": "." }),
            target: target.clone(),
            capability_id: "read".into(),
        };
        let listed_dir = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-win-e2e",
            call: &list_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts,
            checkpoint_root: checkpoint_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(listed_dir.data["entries"][0]["path"], json!(expected_path));

        let search_call = AgentToolCallNative {
            request_id: "req-search".into(),
            call_id: "call-search".into(),
            tool_name: "search_text".into(),
            arguments: json!({ "path": ".", "query": "before" }),
            target: target.clone(),
            capability_id: "read".into(),
        };
        let searched = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-win-e2e",
            call: &search_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts,
            checkpoint_root: checkpoint_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(searched.data["matches"][0]["path"], json!(expected_path));

        let patched = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-win-e2e",
            call: &patch_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts,
            checkpoint_root: checkpoint_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(patched.data["files"][0]["path"], json!(expected_path));

        let listed = checkpoints
            .list_for_task(checkpoint_root.path(), "task-win-e2e")
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].target_path, expected_path);
        assert!(!listed[0].target_path.starts_with(r"\\?\"));

        let preview = preview_file_checkpoint_native(
            checkpoint_root.path(),
            &checkpoints,
            &operations,
            "task-win-e2e",
            &listed[0].checkpoint_id,
            &target,
            &database,
            &credentials,
            &known_hosts,
            None,
        )
        .unwrap();
        assert_eq!(preview.target_path, expected_path);
        assert!(!preview.unchanged);

        let restored = restore_file_checkpoint_native(
            checkpoint_root.path(),
            &checkpoints,
            &operations,
            "task-win-e2e",
            &listed[0].checkpoint_id,
            &target,
            &database,
            &credentials,
            &known_hosts,
            None,
            false,
        )
        .unwrap();
        assert_eq!(restored.action, "restored");
        assert_eq!(restored.checkpoint.target_path, expected_path);
        assert_eq!(fs::read_to_string(&file_path).unwrap(), "<h1>before</h1>\n");
    }

    #[test]
    fn remote_write_resolves_and_creates_missing_parent_directories_safely() {
        use std::collections::BTreeMap;
        use std::sync::Mutex;

        struct FakeRemoteFs {
            entries: Mutex<BTreeMap<String, u32>>,
            concurrent_mkdir_race: Option<String>,
        }

        impl FakeRemoteFs {
            fn stat(perm: u32) -> ssh2::FileStat {
                ssh2::FileStat {
                    size: Some(0),
                    uid: Some(0),
                    gid: Some(0),
                    perm: Some(perm),
                    atime: None,
                    mtime: None,
                }
            }
        }

        impl RemotePathOps for FakeRemoteFs {
            fn lstat_path(&self, path: &Path) -> Result<ssh2::FileStat, ssh2::Error> {
                let key = slash_path(path);
                let entries = self.entries.lock().unwrap();
                entries
                    .get(&key)
                    .copied()
                    .map(Self::stat)
                    .ok_or_else(|| ssh2::Error::new(ssh2::ErrorCode::SFTP(2), "no such file"))
            }

            fn realpath_path(&self, path: &Path) -> Result<PathBuf, ssh2::Error> {
                let key = slash_path(path);
                let entries = self.entries.lock().unwrap();
                if entries.contains_key(&key) {
                    Ok(PathBuf::from(key))
                } else {
                    Err(ssh2::Error::new(ssh2::ErrorCode::SFTP(2), "no such file"))
                }
            }

            fn mkdir_path(&self, path: &Path, mode: u32) -> Result<(), ssh2::Error> {
                let key = slash_path(path);
                let mut entries = self.entries.lock().unwrap();
                if self.concurrent_mkdir_race.as_deref() == Some(key.as_str()) {
                    entries.insert(key, 0o040000 | (mode & 0o777));
                    return Err(ssh2::Error::new(ssh2::ErrorCode::SFTP(4), "failure"));
                }
                let parent = key
                    .rsplit_once('/')
                    .map(|(p, _)| if p.is_empty() { "/" } else { p })
                    .unwrap_or("/");
                if entries
                    .get(parent)
                    .is_none_or(|perm| remote_kind(Some(*perm)) != "directory")
                {
                    return Err(ssh2::Error::new(ssh2::ErrorCode::SFTP(2), "no such file"));
                }
                entries.insert(key, 0o040000 | (mode & 0o777));
                Ok(())
            }
        }

        let mut initial = BTreeMap::new();
        initial.insert("/".into(), 0o040755);
        initial.insert("/root".into(), 0o040700);
        initial.insert("/root/apps".into(), 0o040755);
        initial.insert("/root/link".into(), 0o120777);
        initial.insert("/root/file.txt".into(), 0o100644);
        let sftp = FakeRemoteFs {
            entries: Mutex::new(initial),
            concurrent_mkdir_race: Some("/root/apps/nebula/assets".into()),
        };

        // Preview / write path resolution accepts missing nested parents for both absolute and relative paths.
        assert_eq!(
            resolve_remote_path_with_options(
                &sftp,
                "/root",
                "/root/apps/nebula/assets/index.html",
                true,
                true,
            )
            .unwrap(),
            ("/root/apps/nebula/assets/index.html".into(), false)
        );
        assert_eq!(
            resolve_remote_path_with_options(
                &sftp,
                "/root",
                "apps/nebula/assets/index.html",
                true,
                true,
            )
            .unwrap(),
            ("/root/apps/nebula/assets/index.html".into(), false)
        );
        // Preview must not create directories on disk.
        assert!(!sftp
            .entries
            .lock()
            .unwrap()
            .contains_key("/root/apps/nebula"));

        // Non-write operations (allow_missing_parents=false) report a clear missing-parent error.
        let missing_parent_err = resolve_remote_path_with_options(
            &sftp,
            "/root",
            "/root/apps/nebula/index.html",
            true,
            false,
        )
        .unwrap_err();
        assert_eq!(
            missing_parent_err,
            "Remote parent directory does not exist: /root/apps/nebula"
        );

        // Symlink ancestor, file ancestor, and root escape remain denied even with allow_missing_parents=true.
        assert_eq!(
            resolve_remote_path_with_options(&sftp, "/root", "link/nebula/index.html", true, true)
                .unwrap_err(),
            "Remote symlink traversal is denied"
        );
        assert_eq!(
            resolve_remote_path_with_options(
                &sftp,
                "/root",
                "file.txt/nebula/index.html",
                true,
                true,
            )
            .unwrap_err(),
            "Remote destination parent is not a directory"
        );
        assert_eq!(
            resolve_remote_path_with_options(&sftp, "/root", "/etc/nebula/index.html", true, true)
                .unwrap_err(),
            "Remote path escapes the frozen root"
        );

        // ensure_remote_parent_dirs creates nested dirs (and tolerates concurrent mkdir race).
        let operations = FileOperationRegistryNative::default();
        let operation = operations
            .begin("task-remote-mkdir", "call-remote-mkdir")
            .unwrap();
        ensure_remote_parent_dirs(&sftp, "/root", "/root/apps/nebula/assets", &operation).unwrap();
        assert!(sftp
            .entries
            .lock()
            .unwrap()
            .contains_key("/root/apps/nebula"));
        assert!(sftp
            .entries
            .lock()
            .unwrap()
            .contains_key("/root/apps/nebula/assets"));

        // Re-resolving strictly after directory creation succeeds and reports exists=true.
        assert_eq!(
            resolve_remote_path_with_options(
                &sftp,
                "/root",
                "/root/apps/nebula/assets",
                false,
                false,
            )
            .unwrap(),
            ("/root/apps/nebula/assets".into(), true)
        );

        // ensure_remote_parent_dirs still rejects symlink/file ancestors, traversal, and root escapes.
        assert_eq!(
            ensure_remote_parent_dirs(&sftp, "/root", "/root/link/sub", &operation).unwrap_err(),
            "Remote symlink traversal is denied"
        );
        assert_eq!(
            ensure_remote_parent_dirs(&sftp, "/root", "/root/file.txt/sub", &operation)
                .unwrap_err(),
            "Remote destination parent is not a directory"
        );
        assert_eq!(
            ensure_remote_parent_dirs(&sftp, "/root", "/root/apps/../etc", &operation).unwrap_err(),
            "Remote path traversal is denied"
        );
        assert_eq!(
            ensure_remote_parent_dirs(&sftp, "/root", "/etc/nebula", &operation).unwrap_err(),
            "Remote destination escapes the frozen root"
        );
        assert_eq!(
            resolve_remote_path_with_options(
                &sftp,
                "/root",
                "/root/apps/missing.txt",
                false,
                false
            )
            .unwrap_err(),
            "Remote file or directory does not exist: /root/apps/missing.txt"
        );
    }

    #[test]
    fn apply_patch_calibrates_miscounted_hunk_headers_and_accepts_uppercase_sha256() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let file = workspace.path().join("app.conf");
        let original = "line1\nline2\nline3\nline4\n";
        fs::write(&file, original).unwrap();
        let upper_digest = sha256_hex(original.as_bytes()).to_ascii_uppercase();

        let database = Database::open(&runtime_root.path().join("fixture.db")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let target = AgentToolTargetNative::Local {
            target_id: "local-patch".into(),
            session_id: "terminal".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };

        // Intentionally miscount hunk header (-1,9 +1,9 instead of -1,4 +1,5).
        let miscounted_patch = "\
--- a/app.conf
+++ b/app.conf
@@ -1,9 +1,9 @@
 line1
-line2
+line2_updated
+line2_extra
 line3
 line4
";
        let call = AgentToolCallNative {
            request_id: "req".into(),
            call_id: "patch-calibrated".into(),
            tool_name: "apply_patch".into(),
            arguments: json!({
                "patch": miscounted_patch,
                "preconditions": [{ "path": "app.conf", "sha256": upper_digest }]
            }),
            target: target.clone(),
            capability_id: "cap".into(),
        };
        let result = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(result.data["applied"], true);
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "line1\nline2_updated\nline2_extra\nline3\nline4\n"
        );

        // Malformed hunk syntax must still be rejected without modifying the file.
        let fresh_digest = sha256_hex(fs::read(&file).unwrap().as_slice());
        let invalid_call = AgentToolCallNative {
            request_id: "req".into(),
            call_id: "patch-invalid".into(),
            tool_name: "apply_patch".into(),
            arguments: json!({
                "patch": "--- a/app.conf\n+++ b/app.conf\n@@ -bad +bad @@\n-line1\n+line1b\n",
                "preconditions": [{ "path": "app.conf", "sha256": fresh_digest }]
            }),
            target: target.clone(),
            capability_id: "cap".into(),
        };
        let error = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &invalid_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .err()
        .expect("non-unified patch must fail");
        assert!(error.contains("apply_patch diff is invalid"));

        // Local missing file read reports a clear missing-file error instead of raw revalidation jargon.
        let missing_read = AgentToolCallNative {
            request_id: "req".into(),
            call_id: "read-missing".into(),
            tool_name: "read_file".into(),
            arguments: json!({ "path": "does-not-exist.txt" }),
            target,
            capability_id: "cap".into(),
        };
        let missing_err = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task",
            call: &missing_read,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .err()
        .expect("missing local file must fail");
        assert!(
            missing_err.starts_with("Local file or directory does not exist:"),
            "unexpected error: {missing_err}"
        );
    }

    #[test]
    fn virtual_root_paths_return_actionable_workspace_relative_hints_without_weakening_boundary() {
        let workspace = tempfile::tempdir().unwrap();
        let root = canonical_local_root(workspace.path()).unwrap();
        fs::write(root.join("package.json"), r#"{"name":"demo"}"#).unwrap();

        let root_err = resolve_local_search_path(&root, "/").unwrap_err();
        assert!(root_err.contains("Local path escapes the frozen root"));
        assert!(root_err.contains("Pass '.'"), "unexpected: {root_err}");

        let pkg_err = resolve_local_search_path(&root, "/package.json").unwrap_err();
        assert!(pkg_err.contains("Local path escapes the frozen root"));
        assert!(
            pkg_err.contains("Pass the relative workspace path 'package.json'"),
            "unexpected: {pkg_err}"
        );

        let outside = tempfile::tempdir().unwrap();
        let outside_dir = canonical_local_root(outside.path()).unwrap();
        let escape_err =
            resolve_local_search_path(&root, outside_dir.to_str().unwrap()).unwrap_err();
        assert_eq!(escape_err, "Local path escapes the frozen root");
    }

    #[test]
    fn read_file_supports_line_ranges_with_default_line_numbers_and_preserves_raw_byte_mode() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        fs::write(
            workspace.path().join("sample.ts"),
            "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n",
        )
        .unwrap();
        let database = Database::open(&runtime_root.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::new();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let target = AgentToolTargetNative::Local {
            target_id: "local-1".into(),
            session_id: "term-1".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };

        // Raw byte mode remains unnumbered for backward compatibility.
        let raw_call = AgentToolCallNative {
            request_id: "req-1".into(),
            call_id: "call-raw".into(),
            tool_name: "read_file".into(),
            arguments: json!({ "path": "sample.ts" }),
            target: target.clone(),
            capability_id: "cap-1".into(),
        };
        let raw_out = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-1",
            call: &raw_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(
            raw_out.data["content"],
            "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n"
        );
        assert_eq!(raw_out.data["totalLines"], 4);

        // Line range defaults to numbered output.
        let line_call = AgentToolCallNative {
            call_id: "call-lines".into(),
            arguments: json!({ "path": "sample.ts", "startLine": 2, "endLine": 3 }),
            ..raw_call.clone()
        };
        let line_out = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-1",
            call: &line_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert_eq!(
            line_out.data["content"],
            "2| const b = 2;\n3| const c = 3;\n"
        );
        assert_eq!(line_out.data["startLine"], 2);
        assert_eq!(line_out.data["endLine"], 3);
        assert_eq!(line_out.data["totalLines"], 4);
        assert_eq!(line_out.data["hasMoreLines"], true);

        // Out-of-bounds startLine reports actual totalLines.
        let oob_call = AgentToolCallNative {
            call_id: "call-oob".into(),
            arguments: json!({ "path": "sample.ts", "startLine": 10 }),
            ..raw_call
        };
        let oob_err = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-1",
            call: &oob_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .err()
        .expect("out-of-bounds startLine must fail");
        assert!(oob_err.contains("totalLines=4"), "unexpected: {oob_err}");
    }

    #[test]
    fn search_text_returns_context_lines_when_requested() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        fs::write(
            workspace.path().join("notes.txt"),
            "alpha\nbeta\ntarget_needle\ngamma\ndelta\n",
        )
        .unwrap();
        let database = Database::open(&runtime_root.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::new();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let target = AgentToolTargetNative::Local {
            target_id: "local-1".into(),
            session_id: "term-1".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };

        let call = AgentToolCallNative {
            request_id: "req-search".into(),
            call_id: "call-search".into(),
            tool_name: "search_text".into(),
            arguments: json!({ "path": ".", "query": "target_needle", "contextLines": 2 }),
            target,
            capability_id: "cap-search".into(),
        };
        let out = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-1",
            call: &call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        let first = &out.data["matches"][0];
        assert_eq!(first["line"], 3);
        assert_eq!(first["beforeLines"], json!(["alpha", "beta"]));
        assert_eq!(first["afterLines"], json!(["gamma", "delta"]));
    }

    #[test]
    fn edit_file_supports_atomic_batch_edits_and_redacted_near_match_hints() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let file = workspace.path().join("config.ts");
        let original = "const host = 'a';\nconst port = 8080;\nconst token = 'sk-123456789012345678901234567890';\n";
        fs::write(&file, original).unwrap();
        let digest = sha256_hex(original.as_bytes());
        let database = Database::open(&runtime_root.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::new();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let target = AgentToolTargetNative::Local {
            target_id: "local-1".into(),
            session_id: "term-1".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };

        // Failing second edit leaves file untouched and provides redacted near-match snippet.
        let failing_call = AgentToolCallNative {
            request_id: "req-fail".into(),
            call_id: "call-fail".into(),
            tool_name: "edit_file".into(),
            arguments: json!({
                "path": "config.ts",
                "edits": [
                    { "oldString": "const host = 'a';", "newString": "const host = 'b';" },
                    { "oldString": "const port = 8080;\nconst token = 'wrong';", "newString": "const port = 9090;" }
                ],
                "precondition": { "sha256": digest }
            }),
            target: target.clone(),
            capability_id: "cap-fail".into(),
        };
        let err = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-1",
            call: &failing_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .err()
        .expect("second failing edit must abort atomically");
        assert!(err.contains("edits[1]"), "unexpected error: {err}");
        assert!(
            err.contains("Closest lines"),
            "expected near-match hint: {err}"
        );
        assert!(
            !err.contains("sk-123456789012345678901234567890"),
            "near-match hint must redact secrets: {err}"
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), original);

        // Valid batch applies sequentially in one atomic write.
        let ok_call = AgentToolCallNative {
            call_id: "call-ok".into(),
            arguments: json!({
                "path": "config.ts",
                "edits": [
                    { "oldString": "const host = 'a';", "newString": "const host = 'b';" },
                    { "oldString": "const port = 8080;", "newString": "const port = 9090;" }
                ],
                "precondition": { "sha256": digest }
            }),
            ..failing_call
        };
        execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-1",
            call: &ok_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        let updated = fs::read_to_string(&file).unwrap();
        assert!(updated.contains("const host = 'b';"));
        assert!(updated.contains("const port = 9090;"));
    }

    #[test]
    fn write_and_edit_report_in_memory_syntax_warnings_for_invalid_json_and_yaml() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime_root = tempfile::tempdir().unwrap();
        let database = Database::open(&runtime_root.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::new();
        let known_hosts_path = runtime_root.path().join("known_hosts");
        let checkpoints = CheckpointStoreNative::default();
        let operations = FileOperationRegistryNative::default();
        let target = AgentToolTargetNative::Local {
            target_id: "local-1".into(),
            session_id: "term-1".into(),
            cwd: Some(workspace.path().to_string_lossy().to_string()),
        };

        let bad_json_call = AgentToolCallNative {
            request_id: "req-json".into(),
            call_id: "call-json".into(),
            tool_name: "write_file".into(),
            arguments: json!({
                "path": "settings.json",
                "content": "{ \"port\": 8080, }",
                "precondition": { "mustNotExist": true }
            }),
            target: target.clone(),
            capability_id: "cap-json".into(),
        };
        let bad_out = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-syntax",
            call: &bad_json_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert!(bad_out.summary.contains("Syntax warning"));
        assert!(bad_out.data["syntaxWarning"]
            .as_str()
            .is_some_and(|w| w.contains("invalid JSON")));

        let good_yaml_call = AgentToolCallNative {
            call_id: "call-yaml".into(),
            arguments: json!({
                "path": "service.yml",
                "content": "name: api\nport: 8080\n",
                "precondition": { "mustNotExist": true }
            }),
            ..bad_json_call
        };
        let good_out = execute_file_tool_native(FileExecutionContextNative {
            task_id: "task-syntax",
            call: &good_yaml_call,
            database: &database,
            credentials: &credentials,
            known_hosts_path: &known_hosts_path,
            checkpoint_root: runtime_root.path(),
            checkpoints: &checkpoints,
            operations: &operations,
        })
        .unwrap();
        assert!(good_out.data.get("syntaxWarning").is_none());
    }
}
