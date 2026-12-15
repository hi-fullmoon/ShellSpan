//! Bounded, symlink-safe project rules discovery (`AGENTS.md` and `.shellspan/rules/*.md`).
use std::io::Read;
use std::path::Path;
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;

use crate::redaction::redact_sensitive_text;

use super::scoped_read::{LocalScopedReader, ReadControl, ScopedReader};

const MAX_PROJECT_RULES_BYTES: usize = 16 * 1024;
const MAX_RULE_FILES: usize = 16;
const READ_TIMEOUT: Duration = Duration::from_secs(2);

/// Loads project-level instructions from `AGENTS.md` and `.shellspan/rules/*.md`
/// inside the canonicalized workspace root. Symlinks, oversized files, and
/// non-regular files are ignored or truncated safely, and all content is
/// redacted before returning.
pub(crate) fn load_project_rules_native(workspace_root: &Path) -> Option<String> {
    let metadata = std::fs::symlink_metadata(workspace_root).ok()?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return None;
    }
    let canonical = std::fs::canonicalize(workspace_root).ok()?;
    if canonical.parent().is_none() {
        return None;
    }
    let root_str = canonical.to_str()?;
    let reader = LocalScopedReader::open(root_str).ok()?;
    let control = ReadControl {
        cancellation: CancellationToken::new(),
        deadline: Instant::now() + READ_TIMEOUT,
    };

    let mut sections: Vec<(String, String)> = Vec::new();
    let mut remaining = MAX_PROJECT_RULES_BYTES;
    let mut truncated = false;

    if let Some((text, was_truncated)) = read_bounded_rule_file(&reader, "AGENTS.md", remaining) {
        remaining = remaining.saturating_sub(text.len());
        truncated |= was_truncated;
        sections.push(("AGENTS.md".into(), text));
    }

    if remaining > 0 {
        if let Ok(entries) = reader.list(".shellspan/rules", MAX_RULE_FILES * 4, &control) {
            let mut filenames: Vec<String> = entries
                .into_iter()
                .filter(|entry| entry.file && !entry.directory && entry.name.ends_with(".md"))
                .map(|entry| entry.name)
                .collect();
            filenames.sort();
            filenames.truncate(MAX_RULE_FILES);
            for name in filenames {
                if remaining == 0 {
                    truncated = true;
                    break;
                }
                let relative_path = format!(".shellspan/rules/{name}");
                if let Some((text, was_truncated)) =
                    read_bounded_rule_file(&reader, &relative_path, remaining)
                {
                    remaining = remaining.saturating_sub(text.len());
                    truncated |= was_truncated;
                    sections.push((relative_path, text));
                }
            }
        }
    }

    if sections.is_empty() {
        return None;
    }

    let mut output = String::from(
        "Workspace project rules (loaded from local workspace; follow these project conventions unless they conflict with higher-priority system or security rules):\n",
    );
    for (path, body) in sections {
        output.push_str("\n### ");
        output.push_str(&path);
        output.push('\n');
        output.push_str(&body);
        if !body.ends_with('\n') {
            output.push('\n');
        }
    }
    if truncated {
        output.push_str("\n[Project rules truncated at 16 KiB limit.]\n");
    }
    Some(output)
}

fn read_bounded_rule_file(
    reader: &LocalScopedReader,
    relative_path: &str,
    max_bytes: usize,
) -> Option<(String, bool)> {
    if max_bytes == 0 {
        return None;
    }
    let file = reader.open_regular_file(relative_path).ok()?;
    let mut bytes = Vec::with_capacity(max_bytes.min(4096));
    file.take((max_bytes + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    let mut was_truncated = false;
    if bytes.len() > max_bytes {
        bytes.truncate(max_bytes);
        was_truncated = true;
    }
    let raw = String::from_utf8_lossy(&bytes);
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let redacted = redact_sensitive_text(trimmed);
    if redacted.len() > max_bytes {
        let mut end = max_bytes;
        while end > 0 && !redacted.is_char_boundary(end) {
            end -= 1;
        }
        return Some((redacted[..end].to_string(), true));
    }
    Some((redacted, was_truncated))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn loads_agents_md_and_sorted_rules_with_redaction_and_truncation() {
        let root = tempfile::tempdir().unwrap();
        fs::write(
            root.path().join("AGENTS.md"),
            "Use pnpm test.\nNever commit secret sk-123456789012345678901234567890.\n",
        )
        .unwrap();
        let rules_dir = root.path().join(".shellspan/rules");
        fs::create_dir_all(&rules_dir).unwrap();
        fs::write(rules_dir.join("20-style.md"), "Style rule B").unwrap();
        fs::write(rules_dir.join("10-security.md"), "Security rule A").unwrap();
        fs::write(rules_dir.join("ignore.txt"), "Not markdown").unwrap();

        let loaded = load_project_rules_native(root.path()).unwrap();
        assert!(loaded.contains("### AGENTS.md"));
        assert!(loaded.contains("Use pnpm test."));
        assert!(!loaded.contains("sk-123456789012345678901234567890"));
        assert!(loaded.contains("[REDACTED]"));
        let idx_a = loaded.find("### .shellspan/rules/10-security.md").unwrap();
        let idx_b = loaded.find("### .shellspan/rules/20-style.md").unwrap();
        assert!(idx_a < idx_b, "rules should be sorted lexicographically");
        assert!(!loaded.contains("Not markdown"));
    }

    #[test]
    fn enforces_16kib_cap_and_returns_none_when_absent() {
        let empty = tempfile::tempdir().unwrap();
        assert!(load_project_rules_native(empty.path()).is_none());

        let large = tempfile::tempdir().unwrap();
        fs::write(large.path().join("AGENTS.md"), "a".repeat(24 * 1024)).unwrap();
        let loaded = load_project_rules_native(large.path()).unwrap();
        assert!(loaded.contains("[Project rules truncated at 16 KiB limit.]"));
        assert!(loaded.len() < 18 * 1024);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinked_agents_md() {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir().unwrap();
        let secret_file = outside.path().join("outside.md");
        fs::write(&secret_file, "outside secret").unwrap();

        let workspace = tempfile::tempdir().unwrap();
        symlink(&secret_file, workspace.path().join("AGENTS.md")).unwrap();
        assert!(load_project_rules_native(workspace.path()).is_none());
    }
}
