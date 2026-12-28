use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::protocol::RpcError;

const DEFAULT_MAX_LIST_ENTRIES: usize = 2_000;
const HARD_MAX_LIST_ENTRIES: usize = 20_000;
const DEFAULT_MAX_READ_BYTES: usize = 1024 * 1024;
const HARD_MAX_READ_BYTES: usize = 8 * 1024 * 1024;
const DEFAULT_MAX_SEARCH_MATCHES: usize = 200;
const HARD_MAX_SEARCH_MATCHES: usize = 2_000;
const DEFAULT_MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const HARD_MAX_SEARCH_FILES: usize = 25_000;
const HARD_MAX_SEARCH_DEPTH: usize = 48;

const DEFAULT_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".next",
    ".nuxt",
    "dist",
    "build",
    "__pycache__",
    ".venv",
    "venv",
    ".mypy_cache",
    ".pytest_cache",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatParams {
    pub path: String,
    #[serde(default = "default_true")]
    pub follow_symlinks: bool,
    #[serde(default)]
    pub include_sha256: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatResult {
    pub path: String,
    pub exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permissions: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListParams {
    pub path: String,
    #[serde(default)]
    pub max_entries: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryItem {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub size: u64,
    pub permissions: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListResult {
    pub path: String,
    pub entries: Vec<DirEntryItem>,
    pub truncated: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadParams {
    pub path: String,
    #[serde(default)]
    pub offset_bytes: u64,
    #[serde(default)]
    pub max_bytes: Option<usize>,
    #[serde(default)]
    pub start_line: Option<usize>,
    #[serde(default)]
    pub end_line: Option<usize>,
    #[serde(default)]
    pub include_sha256: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadResult {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_base64: Option<String>,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_lines: Option<usize>,
    pub truncated: bool,
    pub binary: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchParams {
    pub root: String,
    pub query: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub context_lines: usize,
    #[serde(default)]
    pub max_matches: Option<usize>,
    #[serde(default)]
    pub max_file_bytes: Option<u64>,
    #[serde(default)]
    pub include_hidden: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub path: String,
    pub line: usize,
    pub column: usize,
    pub text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub context_before: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub context_after: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub root: String,
    pub matches: Vec<SearchMatch>,
    pub files_scanned: usize,
    pub truncated: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteAtomicParams {
    pub path: String,
    pub content_base64: String,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub create_parents: bool,
    #[serde(default)]
    pub mode: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteAtomicResult {
    pub path: String,
    pub bytes_written: u64,
    pub sha256: String,
}

fn default_true() -> bool {
    true
}

fn validate_abs_path(raw: &str) -> Result<PathBuf, RpcError> {
    if raw.is_empty() || raw.contains('\0') {
        return Err(RpcError::invalid_path("path is empty or contains NUL"));
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(RpcError::invalid_path("path must be absolute"));
    }
    Ok(path)
}

fn map_io_err(err: io::Error, context: &str) -> RpcError {
    match err.kind() {
        io::ErrorKind::NotFound => RpcError::not_found(format!("{context}: {err}")),
        io::ErrorKind::PermissionDenied => RpcError::permission_denied(format!("{context}: {err}")),
        _ => RpcError::internal(format!("{context}: {err}")),
    }
}

fn file_kind(meta: &fs::Metadata) -> &'static str {
    let ft = meta.file_type();
    if ft.is_symlink() {
        "symlink"
    } else if ft.is_dir() {
        "directory"
    } else if ft.is_file() {
        "file"
    } else {
        "other"
    }
}

fn modified_ms(meta: &fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

fn sha256_file(path: &Path) -> Result<String, RpcError> {
    let mut file = File::open(path).map_err(|e| map_io_err(e, "open for sha256"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0_u8; 32 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| map_io_err(e, "read for sha256"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn handle_stat(params: StatParams) -> Result<StatResult, RpcError> {
    let path = validate_abs_path(&params.path)?;
    let meta_res = if params.follow_symlinks {
        fs::metadata(&path)
    } else {
        fs::symlink_metadata(&path)
    };
    let meta = match meta_res {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Ok(StatResult {
                path: params.path,
                exists: false,
                kind: None,
                size: None,
                permissions: None,
                modified_ms: None,
                sha256: None,
            });
        }
        Err(err) => return Err(map_io_err(err, "stat")),
    };
    let kind = file_kind(&meta).to_string();
    let sha = if params.include_sha256 && meta.is_file() {
        Some(sha256_file(&path)?)
    } else {
        None
    };
    Ok(StatResult {
        path: params.path,
        exists: true,
        kind: Some(kind),
        size: Some(meta.len()),
        permissions: Some(meta.permissions().mode()),
        modified_ms: modified_ms(&meta),
        sha256: sha,
    })
}

pub fn handle_list(params: ListParams, cancel: &AtomicBool) -> Result<ListResult, RpcError> {
    let path = validate_abs_path(&params.path)?;
    let limit = params
        .max_entries
        .unwrap_or(DEFAULT_MAX_LIST_ENTRIES)
        .clamp(1, HARD_MAX_LIST_ENTRIES);
    let read_dir = fs::read_dir(&path).map_err(|e| map_io_err(e, "read_dir"))?;
    let mut entries = Vec::new();
    let mut truncated = false;
    for item in read_dir {
        if cancel.load(Ordering::Relaxed) {
            return Err(RpcError::cancelled());
        }
        let Ok(entry) = item else {
            continue;
        };
        if entries.len() >= limit {
            truncated = true;
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let entry_path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&entry_path) else {
            continue;
        };
        entries.push(DirEntryItem {
            name,
            path: entry_path.to_string_lossy().into_owned(),
            kind: file_kind(&meta).to_string(),
            size: meta.len(),
            permissions: meta.permissions().mode(),
            modified_ms: modified_ms(&meta),
        });
    }
    entries.sort_by(|a, b| {
        let a_dir = a.kind == "directory";
        let b_dir = b.kind == "directory";
        b_dir
            .cmp(&a_dir)
            .then_with(|| {
                a.name
                    .to_ascii_lowercase()
                    .cmp(&b.name.to_ascii_lowercase())
            })
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(ListResult {
        path: params.path,
        entries,
        truncated,
    })
}

pub fn handle_read(params: ReadParams, cancel: &AtomicBool) -> Result<ReadResult, RpcError> {
    let path = validate_abs_path(&params.path)?;
    let meta = fs::metadata(&path).map_err(|e| map_io_err(e, "stat file"))?;
    if !meta.is_file() {
        return Err(RpcError::invalid_path("target path is not a regular file"));
    }
    let file_size = meta.len();
    let max_bytes = params
        .max_bytes
        .unwrap_or(DEFAULT_MAX_READ_BYTES)
        .clamp(1, HARD_MAX_READ_BYTES);
    let mut file = File::open(&path).map_err(|e| map_io_err(e, "open file"))?;
    if params.offset_bytes > 0 && params.start_line.is_none() {
        file.seek(SeekFrom::Start(params.offset_bytes))
            .map_err(|e| map_io_err(e, "seek file"))?;
    }
    let mut raw = Vec::new();
    let mut buf = [0_u8; 32 * 1024];
    let mut truncated = false;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(RpcError::cancelled());
        }
        let remaining = (max_bytes + 1).saturating_sub(raw.len());
        if remaining == 0 {
            truncated = true;
            break;
        }
        let to_read = remaining.min(buf.len());
        let n = file
            .read(&mut buf[..to_read])
            .map_err(|e| map_io_err(e, "read file"))?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&buf[..n]);
        if raw.len() > max_bytes {
            raw.truncate(max_bytes);
            truncated = true;
            break;
        }
    }

    let sha256 = if params.include_sha256 {
        if params.offset_bytes == 0 && !truncated {
            let mut hasher = Sha256::new();
            hasher.update(&raw);
            Some(hex::encode(hasher.finalize()))
        } else {
            Some(sha256_file(&path)?)
        }
    } else {
        None
    };

    let sample_len = raw.len().min(8192);
    let looks_binary = raw[..sample_len].contains(&0);
    if looks_binary {
        return Ok(ReadResult {
            path: params.path,
            text: None,
            content_base64: Some(base64::engine::general_purpose::STANDARD.encode(&raw)),
            size: file_size,
            total_lines: None,
            truncated,
            binary: true,
            sha256,
        });
    }

    match String::from_utf8(raw) {
        Ok(full_text) => {
            let all_lines: Vec<&str> = full_text.lines().collect();
            let total_lines = all_lines.len();
            let text = if params.start_line.is_some() || params.end_line.is_some() {
                let start = params.start_line.unwrap_or(1).max(1);
                let end = params.end_line.unwrap_or(total_lines).min(total_lines);
                if start > end || start > total_lines {
                    String::new()
                } else {
                    all_lines[(start - 1)..end].join("\n")
                }
            } else {
                full_text
            };
            Ok(ReadResult {
                path: params.path,
                text: Some(text),
                content_base64: None,
                size: file_size,
                total_lines: Some(total_lines),
                truncated,
                binary: false,
                sha256,
            })
        }
        Err(utf8_err) => {
            let bytes = utf8_err.into_bytes();
            Ok(ReadResult {
                path: params.path,
                text: None,
                content_base64: Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
                size: file_size,
                total_lines: None,
                truncated,
                binary: true,
                sha256,
            })
        }
    }
}

pub fn handle_search(params: SearchParams, cancel: &AtomicBool) -> Result<SearchResult, RpcError> {
    let root = validate_abs_path(&params.root)?;
    if params.query.is_empty() {
        return Err(RpcError::invalid_params("search query must not be empty"));
    }
    let pattern = if params.regex {
        params.query.clone()
    } else {
        regex::escape(&params.query)
    };
    let matcher = RegexBuilder::new(&pattern)
        .case_insensitive(!params.case_sensitive)
        .size_limit(4 * 1024 * 1024)
        .build()
        .map_err(|err| RpcError::invalid_params(format!("invalid search pattern: {err}")))?;

    let max_matches = params
        .max_matches
        .unwrap_or(DEFAULT_MAX_SEARCH_MATCHES)
        .clamp(1, HARD_MAX_SEARCH_MATCHES);
    let max_file_bytes = params
        .max_file_bytes
        .unwrap_or(DEFAULT_MAX_SEARCH_FILE_BYTES)
        .min(16 * 1024 * 1024);
    let context_lines = params.context_lines.min(10);

    let root_meta = fs::metadata(&root).map_err(|e| map_io_err(e, "stat search root"))?;
    let mut matches = Vec::new();
    let mut files_scanned = 0_usize;
    let mut truncated = false;

    if root_meta.is_file() {
        files_scanned = 1;
        search_single_file(
            &root,
            &matcher,
            max_file_bytes,
            context_lines,
            max_matches,
            &mut matches,
            &mut truncated,
        );
        return Ok(SearchResult {
            root: params.root,
            matches,
            files_scanned,
            truncated,
        });
    }
    if !root_meta.is_dir() {
        return Err(RpcError::invalid_path(
            "search root must be a regular file or directory",
        ));
    }

    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    queue.push_back((root, 0));

    while let Some((dir, depth)) = queue.pop_front() {
        if cancel.load(Ordering::Relaxed) {
            return Err(RpcError::cancelled());
        }
        if depth > HARD_MAX_SEARCH_DEPTH {
            continue;
        }
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<PathBuf> = read_dir
            .filter_map(|e| e.ok().map(|entry| entry.path()))
            .collect();
        children.sort();
        for child in children {
            if cancel.load(Ordering::Relaxed) {
                return Err(RpcError::cancelled());
            }
            if matches.len() >= max_matches || files_scanned >= HARD_MAX_SEARCH_FILES {
                truncated = true;
                break;
            }
            let Some(name) = child.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !params.include_hidden && name.starts_with('.') {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&child) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if DEFAULT_SKIP_DIRS.contains(&name) {
                    continue;
                }
                queue.push_back((child, depth + 1));
            } else if meta.is_file() {
                files_scanned += 1;
                if meta.len() > max_file_bytes {
                    continue;
                }
                search_single_file(
                    &child,
                    &matcher,
                    max_file_bytes,
                    context_lines,
                    max_matches,
                    &mut matches,
                    &mut truncated,
                );
            }
        }
        if truncated {
            break;
        }
    }

    Ok(SearchResult {
        root: params.root,
        matches,
        files_scanned,
        truncated,
    })
}

fn search_single_file(
    path: &Path,
    matcher: &regex::Regex,
    max_file_bytes: u64,
    context_lines: usize,
    max_matches: usize,
    out: &mut Vec<SearchMatch>,
    truncated: &mut bool,
) {
    let Ok(file) = File::open(path) else {
        return;
    };
    let mut raw = Vec::new();
    let limit = (max_file_bytes as usize).saturating_add(1);
    let Ok(_) = file.take(limit as u64).read_to_end(&mut raw) else {
        return;
    };
    if raw.len() as u64 > max_file_bytes {
        return;
    }
    let probe = raw.len().min(4096);
    if raw[..probe].contains(&0) {
        return;
    }
    let Ok(content) = String::from_utf8(raw) else {
        return;
    };
    let lines: Vec<&str> = content.lines().collect();
    let path_str = path.to_string_lossy().into_owned();
    for (idx, line) in lines.iter().enumerate() {
        if let Some(found) = matcher.find(line) {
            if out.len() >= max_matches {
                *truncated = true;
                return;
            }
            let context_before = if context_lines > 0 {
                let start = idx.saturating_sub(context_lines);
                lines[start..idx].iter().map(|s| (*s).to_string()).collect()
            } else {
                Vec::new()
            };
            let context_after = if context_lines > 0 {
                let end = (idx + 1 + context_lines).min(lines.len());
                lines[(idx + 1)..end]
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect()
            } else {
                Vec::new()
            };
            out.push(SearchMatch {
                path: path_str.clone(),
                line: idx + 1,
                column: found.start() + 1,
                text: (*line).to_string(),
                context_before,
                context_after,
            });
        }
    }
}

pub fn handle_write_atomic(params: WriteAtomicParams) -> Result<WriteAtomicResult, RpcError> {
    let path = validate_abs_path(&params.path)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&params.content_base64)
        .map_err(|err| RpcError::invalid_params(format!("invalid base64 payload: {err}")))?;
    if bytes.len() > HARD_MAX_READ_BYTES {
        return Err(RpcError::limit_exceeded(format!(
            "write payload exceeds max size ({HARD_MAX_READ_BYTES} bytes)"
        )));
    }

    if let Some(expected) = params.expected_sha256.as_deref() {
        if path.exists() {
            let actual = sha256_file(&path)?;
            if !actual.eq_ignore_ascii_case(expected) {
                return Err(RpcError::conflict(format!(
                    "file modified concurrently: expected sha256 {expected}, actual {actual}"
                )));
            }
        } else if !expected.is_empty() {
            return Err(RpcError::conflict(
                "expected existing file with matching sha256, but target does not exist",
            ));
        }
    }

    let parent = path
        .parent()
        .ok_or_else(|| RpcError::invalid_path("target path has no parent directory"))?;
    if params.create_parents {
        fs::create_dir_all(parent).map_err(|e| map_io_err(e, "create parent directories"))?;
    }

    let existing_mode = fs::metadata(&path)
        .ok()
        .map(|m| m.permissions().mode() & 0o777);
    let target_mode = params.mode.or(existing_mode).unwrap_or(0o644) & 0o777;

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| RpcError::invalid_path("invalid target file name"))?;
    let tmp_path = parent.join(format!(".{file_name}.shellspan-tmp.{pid}.{nonce}"));

    let write_res = (|| -> Result<(), RpcError> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| map_io_err(e, "create staging file"))?;
        file.set_permissions(fs::Permissions::from_mode(target_mode))
            .map_err(|e| map_io_err(e, "set staging file permissions"))?;
        file.write_all(&bytes)
            .map_err(|e| map_io_err(e, "write staging file"))?;
        file.sync_all()
            .map_err(|e| map_io_err(e, "sync staging file"))?;
        fs::rename(&tmp_path, &path).map_err(|e| map_io_err(e, "rename staging file"))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let sha256 = hex::encode(hasher.finalize());
    Ok(WriteAtomicResult {
        path: params.path,
        bytes_written: bytes.len() as u64,
        sha256,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "shellspan-helper-test-{label}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn atomic_write_enforces_expected_sha256_and_read_returns_lines() {
        let dir = temp_dir("atomic");
        let file = dir.join("app.conf");
        let first = handle_write_atomic(WriteAtomicParams {
            path: file.to_string_lossy().into_owned(),
            content_base64: base64::engine::general_purpose::STANDARD.encode("line1\nline2\nline3"),
            expected_sha256: None,
            create_parents: false,
            mode: Some(0o600),
        })
        .unwrap();
        assert_eq!(first.bytes_written, 17);

        // Wrong expected sha256 must fail with CONFLICT.
        let conflict = handle_write_atomic(WriteAtomicParams {
            path: file.to_string_lossy().into_owned(),
            content_base64: base64::engine::general_purpose::STANDARD.encode("overwrite"),
            expected_sha256: Some("0000".to_string()),
            create_parents: false,
            mode: None,
        })
        .unwrap_err();
        assert_eq!(conflict.code, "CONFLICT");

        // Matching sha256 succeeds.
        let second = handle_write_atomic(WriteAtomicParams {
            path: file.to_string_lossy().into_owned(),
            content_base64: base64::engine::general_purpose::STANDARD.encode("alpha\nbeta\ngamma"),
            expected_sha256: Some(first.sha256),
            create_parents: false,
            mode: None,
        })
        .unwrap();

        let cancel = AtomicBool::new(false);
        let read = handle_read(
            ReadParams {
                path: file.to_string_lossy().into_owned(),
                offset_bytes: 0,
                max_bytes: None,
                start_line: Some(2),
                end_line: Some(3),
                include_sha256: true,
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(read.text.as_deref(), Some("beta\ngamma"));
        assert_eq!(read.total_lines, Some(3));
        assert_eq!(read.sha256.as_deref(), Some(second.sha256.as_str()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_skips_binary_and_node_modules_and_supports_context() {
        let dir = temp_dir("search");
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        fs::write(
            dir.join("src/main.rs"),
            "fn a() {}\nfn listen_port() {}\nfn b() {}\n",
        )
        .unwrap();
        fs::write(dir.join("node_modules/pkg/index.js"), "listen_port()\n").unwrap();
        fs::write(dir.join("src/bin.dat"), b"\x00\x01listen_port\x00").unwrap();

        let cancel = AtomicBool::new(false);
        let res = handle_search(
            SearchParams {
                root: dir.to_string_lossy().into_owned(),
                query: "listen_port".to_string(),
                regex: false,
                case_sensitive: true,
                context_lines: 1,
                max_matches: Some(10),
                max_file_bytes: None,
                include_hidden: false,
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(res.matches.len(), 1);
        assert_eq!(res.matches[0].line, 2);
        assert_eq!(res.matches[0].context_before, vec!["fn a() {}"]);
        assert_eq!(res.matches[0].context_after, vec!["fn b() {}"]);

        let _ = fs::remove_dir_all(&dir);
    }
}
