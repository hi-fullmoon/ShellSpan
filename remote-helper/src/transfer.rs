use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::protocol::RpcError;

const DEFAULT_CHUNK_BYTES: usize = 512 * 1024;
const HARD_MAX_CHUNK_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_ZSTD_LEVEL: i32 = 3;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadCompressedChunkParams {
    pub path: String,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub max_bytes: Option<usize>,
    #[serde(default)]
    pub compression_level: Option<i32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadCompressedChunkResult {
    pub path: String,
    pub offset: u64,
    pub raw_bytes: usize,
    pub compressed_bytes: usize,
    pub total_size: u64,
    pub eof: bool,
    pub chunk_sha256: String,
    pub data_zstd_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteCompressedFileParams {
    pub path: String,
    pub data_zstd_base64: String,
    pub expected_raw_sha256: String,
    #[serde(default)]
    pub create_parents: bool,
    #[serde(default)]
    pub mode: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteCompressedFileResult {
    pub path: String,
    pub bytes_written: u64,
    pub sha256: String,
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

pub fn handle_read_compressed_chunk(
    params: ReadCompressedChunkParams,
    cancel: &AtomicBool,
) -> Result<ReadCompressedChunkResult, RpcError> {
    if cancel.load(Ordering::Relaxed) {
        return Err(RpcError::cancelled());
    }
    let path = validate_abs_path(&params.path)?;
    let meta = fs::symlink_metadata(&path).map_err(|e| map_io_err(e, "lstat file"))?;
    if !meta.file_type().is_file() {
        return Err(RpcError::invalid_path(
            "transfer.read_zstd only supports regular files",
        ));
    }
    let total_size = meta.len();
    let max_bytes = params
        .max_bytes
        .unwrap_or(DEFAULT_CHUNK_BYTES)
        .clamp(4096, HARD_MAX_CHUNK_BYTES);
    let mut file = File::open(&path).map_err(|e| map_io_err(e, "open file"))?;
    if params.offset > 0 {
        file.seek(SeekFrom::Start(params.offset))
            .map_err(|e| map_io_err(e, "seek file"))?;
    }
    let mut raw = vec![0_u8; max_bytes];
    let mut filled = 0_usize;
    while filled < max_bytes {
        if cancel.load(Ordering::Relaxed) {
            return Err(RpcError::cancelled());
        }
        let n = file
            .read(&mut raw[filled..])
            .map_err(|e| map_io_err(e, "read chunk"))?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    raw.truncate(filled);

    let level = params
        .compression_level
        .unwrap_or(DEFAULT_ZSTD_LEVEL)
        .clamp(1, 9);
    let compressed = zstd::bulk::compress(&raw, level)
        .map_err(|e| RpcError::internal(format!("zstd compress failed: {e}")))?;
    let chunk_sha256 = hex::encode(Sha256::digest(&raw));
    let eof = params.offset.saturating_add(raw.len() as u64) >= total_size || raw.is_empty();

    Ok(ReadCompressedChunkResult {
        path: params.path,
        offset: params.offset,
        raw_bytes: raw.len(),
        compressed_bytes: compressed.len(),
        total_size,
        eof,
        chunk_sha256,
        data_zstd_base64: base64::engine::general_purpose::STANDARD.encode(&compressed),
    })
}

pub fn handle_write_compressed_file(
    params: WriteCompressedFileParams,
    cancel: &AtomicBool,
) -> Result<WriteCompressedFileResult, RpcError> {
    if cancel.load(Ordering::Relaxed) {
        return Err(RpcError::cancelled());
    }
    let path = validate_abs_path(&params.path)?;
    let compressed = base64::engine::general_purpose::STANDARD
        .decode(&params.data_zstd_base64)
        .map_err(|e| RpcError::invalid_params(format!("invalid base64 zstd payload: {e}")))?;
    let mut decoder = zstd::stream::read::Decoder::new(io::Cursor::new(&compressed))
        .map_err(|e| RpcError::invalid_params(format!("invalid zstd stream: {e}")))?;
    let mut raw = Vec::new();
    let max_decode = 16 * 1024 * 1024_u64;
    decoder
        .by_ref()
        .take(max_decode + 1)
        .read_to_end(&mut raw)
        .map_err(|e| RpcError::invalid_params(format!("zstd decompress failed: {e}")))?;
    if raw.len() as u64 > max_decode {
        return Err(RpcError::limit_exceeded(
            "decompressed upload exceeds single-shot limit (16 MiB)",
        ));
    }

    let actual_sha256 = hex::encode(Sha256::digest(&raw));
    if !actual_sha256.eq_ignore_ascii_case(&params.expected_raw_sha256) {
        return Err(RpcError::conflict(format!(
            "upload sha256 mismatch: expected {}, got {}",
            params.expected_raw_sha256, actual_sha256
        )));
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
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| RpcError::invalid_path("invalid target file name"))?;
    let tmp_path = parent.join(format!(
        ".{file_name}.shellspan-zstd.{}.{nonce}",
        std::process::id()
    ));

    let write_res = (|| -> Result<(), RpcError> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| map_io_err(e, "create staging file"))?;
        file.set_permissions(fs::Permissions::from_mode(target_mode))
            .map_err(|e| map_io_err(e, "set staging permissions"))?;
        file.write_all(&raw)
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

    Ok(WriteCompressedFileResult {
        path: params.path,
        bytes_written: raw.len() as u64,
        sha256: actual_sha256,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_zstd_write_and_chunked_read_with_sha256_verification() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "shellspan-helper-zstd-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("payload.log");

        let payload = "INFO hello shellspan remote helper zstd stream\n".repeat(400);
        let expected_sha = hex::encode(Sha256::digest(payload.as_bytes()));
        let compressed = zstd::bulk::compress(payload.as_bytes(), 3).unwrap();
        assert!(compressed.len() < payload.len() / 5);

        let cancel = AtomicBool::new(false);
        let written = handle_write_compressed_file(
            WriteCompressedFileParams {
                path: target.to_string_lossy().into_owned(),
                data_zstd_base64: base64::engine::general_purpose::STANDARD.encode(&compressed),
                expected_raw_sha256: expected_sha.clone(),
                create_parents: false,
                mode: Some(0o600),
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(written.bytes_written, payload.len() as u64);
        assert_eq!(written.sha256, expected_sha);

        // Read back in 4096-byte compressed chunks and reassemble.
        let mut reassembled = Vec::new();
        let mut offset = 0_u64;
        loop {
            let chunk = handle_read_compressed_chunk(
                ReadCompressedChunkParams {
                    path: target.to_string_lossy().into_owned(),
                    offset,
                    max_bytes: Some(4096),
                    compression_level: Some(3),
                },
                &cancel,
            )
            .unwrap();
            let comp = base64::engine::general_purpose::STANDARD
                .decode(&chunk.data_zstd_base64)
                .unwrap();
            let raw = zstd::stream::decode_all(io::Cursor::new(&comp)).unwrap();
            assert_eq!(hex::encode(Sha256::digest(&raw)), chunk.chunk_sha256);
            reassembled.extend_from_slice(&raw);
            offset += raw.len() as u64;
            if chunk.eof {
                break;
            }
        }
        assert_eq!(reassembled, payload.as_bytes());
        let _ = fs::remove_dir_all(&dir);
    }
}
