use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use sha2::{Digest, Sha256};

pub(crate) const EXPECTED_PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HelperManifest {
    pub(crate) protocol_version: u32,
    pub(crate) helper_version: String,
    pub(crate) entries: Vec<HelperManifestEntry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HelperManifestEntry {
    pub(crate) os: String,
    pub(crate) arch: String,
    pub(crate) filename: String,
    pub(crate) size: u64,
    pub(crate) sha256: String,
}

#[derive(Debug, Clone)]
pub(crate) struct HelperBinaryAsset {
    pub(crate) protocol_version: u32,
    pub(crate) version: String,
    pub(crate) sha256: String,
    pub(crate) bytes: Vec<u8>,
}

pub(crate) fn normalize_remote_arch(uname_m: &str) -> Option<&'static str> {
    match uname_m.trim() {
        "x86_64" | "amd64" => Some("x86_64"),
        "aarch64" | "arm64" => Some("aarch64"),
        _ => None,
    }
}

pub(crate) fn normalize_remote_os(uname_s: &str) -> Option<&'static str> {
    match uname_s.trim().to_ascii_lowercase().as_str() {
        "linux" => Some("linux"),
        "darwin" => Some("macos"),
        _ => None,
    }
}

pub(crate) fn candidate_asset_dirs(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(explicit) = std::env::var("SHELLSPAN_REMOTE_HELPER_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            dirs.push(PathBuf::from(trimmed));
        }
    }
    if let Some(res) = resource_dir {
        dirs.push(res.join("remote-helper"));
    }
    // Dev/workspace fallback
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    dirs.push(manifest_dir.join("target/remote-helper/generated"));
    dirs
}

pub(crate) fn load_helper_asset(
    resource_dir: Option<&Path>,
    os: &str,
    arch: &str,
) -> Result<HelperBinaryAsset, String> {
    let dirs = candidate_asset_dirs(resource_dir);
    let mut last_err = None;
    for dir in dirs {
        let manifest_path = dir.join("manifest.json");
        if !manifest_path.is_file() {
            continue;
        }
        match load_from_dir(&dir, &manifest_path, os, arch) {
            Ok(asset) => return Ok(asset),
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| {
        format!(
            "No bundled shellspan-helper binary found for {os}/{arch}. \
             Build Linux musl helpers via `node scripts/remote-helper/build.mjs`."
        )
    }))
}

fn load_from_dir(
    dir: &Path,
    manifest_path: &Path,
    os: &str,
    arch: &str,
) -> Result<HelperBinaryAsset, String> {
    let manifest_text = fs::read_to_string(manifest_path)
        .map_err(|err| format!("failed to read remote-helper manifest: {err}"))?;
    let manifest: HelperManifest = serde_json::from_str(&manifest_text)
        .map_err(|err| format!("invalid remote-helper manifest JSON: {err}"))?;
    if manifest.protocol_version != EXPECTED_PROTOCOL_VERSION {
        return Err(format!(
            "remote-helper manifest protocol version {} does not match expected {}",
            manifest.protocol_version, EXPECTED_PROTOCOL_VERSION
        ));
    }
    let entry = manifest
        .entries
        .iter()
        .find(|e| e.os == os && e.arch == arch)
        .ok_or_else(|| {
            format!(
                "remote-helper manifest has no binary for {os}/{arch} (available: {})",
                manifest
                    .entries
                    .iter()
                    .map(|e| format!("{}/{}", e.os, e.arch))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        })?;
    if entry.filename.contains('/')
        || entry.filename.contains('\\')
        || entry.filename.contains("..")
    {
        return Err("invalid remote-helper asset filename in manifest".to_string());
    }
    let asset_path = dir.join(&entry.filename);
    let raw = fs::read(&asset_path).map_err(|err| {
        format!(
            "failed to read helper asset {}: {err}",
            asset_path.display()
        )
    })?;
    let bytes = if entry.filename.ends_with(".zst") {
        zstd::stream::decode_all(std::io::Cursor::new(&raw))
            .map_err(|err| format!("failed to decompress zstd helper asset: {err}"))?
    } else {
        raw
    };
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let actual_sha256 = hex::encode(hasher.finalize());
    if !actual_sha256.eq_ignore_ascii_case(&entry.sha256) {
        return Err(format!(
            "local helper asset SHA-256 mismatch for {}: expected {}, got {}",
            entry.filename, entry.sha256, actual_sha256
        ));
    }
    if entry.size > 0 && bytes.len() as u64 != entry.size && !entry.filename.ends_with(".zst") {
        return Err(format!(
            "local helper asset size mismatch for {}: expected {}, got {}",
            entry.filename,
            entry.size,
            bytes.len()
        ));
    }
    Ok(HelperBinaryAsset {
        protocol_version: manifest.protocol_version,
        version: manifest.helper_version,
        sha256: actual_sha256,
        bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_linux_architectures_and_verifies_asset_sha256() {
        assert_eq!(normalize_remote_arch("x86_64"), Some("x86_64"));
        assert_eq!(normalize_remote_arch("amd64"), Some("x86_64"));
        assert_eq!(normalize_remote_arch("aarch64"), Some("aarch64"));
        assert_eq!(normalize_remote_arch("arm64"), Some("aarch64"));
        assert_eq!(normalize_remote_arch("riscv64"), None);

        let temp = tempfile::tempdir().unwrap();
        let payload = b"#!/bin/sh\necho ok\n";
        let sha = hex::encode(Sha256::digest(payload));
        let bin_name = "shellspan-helper-linux-x86_64";
        fs::write(temp.path().join(bin_name), payload).unwrap();
        let manifest = serde_json::json!({
            "protocolVersion": 1,
            "helperVersion": "0.1.0",
            "entries": [{
                "os": "linux",
                "arch": "x86_64",
                "filename": bin_name,
                "size": payload.len(),
                "sha256": sha,
            }]
        });
        let manifest_path = temp.path().join("manifest.json");
        fs::write(&manifest_path, manifest.to_string()).unwrap();

        let loaded = load_from_dir(temp.path(), &manifest_path, "linux", "x86_64").unwrap();
        assert_eq!(loaded.version, "0.1.0");
        assert_eq!(loaded.bytes, payload);

        // Tampered file must fail SHA-256 check.
        fs::write(temp.path().join(bin_name), b"tampered").unwrap();
        let err = load_from_dir(temp.path(), &manifest_path, "linux", "x86_64").unwrap_err();
        assert!(err.contains("SHA-256 mismatch"), "{err}");
    }
}
