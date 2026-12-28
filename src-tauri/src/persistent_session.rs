//! Managed remote `tmux` persistent session bootstrap.
//!
//! When enabled on an SSH connection profile, ShellSpan wraps the remote PTY
//! startup in a POSIX `sh` snippet that attaches to (or creates) a uniquely
//! named `tmux` session (`ss-<hex>`). If the network drops or the laptop sleeps,
//! the remote `tmux` server keeps processes and scrollback alive so reconnecting
//! with the same session name re-attaches seamlessly. If `tmux` is not installed
//! on the remote host, startup degrades cleanly to the user's login shell.

const MIN_HEX_LEN: usize = 8;
const MAX_HEX_LEN: usize = 32;

pub(crate) fn fallback_persistent_session_name(seed: &str) -> String {
    let hex: String = seed
        .chars()
        .filter(char::is_ascii_hexdigit)
        .take(16)
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    if hex.len() >= MIN_HEX_LEN {
        format!("ss-{hex}")
    } else {
        format!("ss-{}", &uuid::Uuid::new_v4().simple().to_string()[..16])
    }
}

pub(crate) fn validate_persistent_session_name(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    let Some(hex) = trimmed.strip_prefix("ss-") else {
        return Err("persistent session name must start with 'ss-'".to_string());
    };
    if hex.len() < MIN_HEX_LEN || hex.len() > MAX_HEX_LEN {
        return Err("persistent session name length is out of bounds".to_string());
    }
    if !hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err("persistent session name must contain lowercase hex characters".to_string());
    }
    Ok(trimmed)
}

fn posix_single_quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            quoted.push_str("'\"'\"'");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}

pub(crate) fn build_persistent_session_command(
    session_name: &str,
    initial_directory: Option<&str>,
    prefer_remote_helper: bool,
) -> Result<String, String> {
    let tmux_fallback = build_persistent_tmux_command(session_name, initial_directory)?;
    if !prefer_remote_helper {
        return Ok(tmux_fallback);
    }
    let validated_name = validate_persistent_session_name(session_name)?;
    let quoted_name = posix_single_quote(validated_name);
    let cwd_flag = match initial_directory {
        Some(dir) if !dir.is_empty() => {
            if dir.chars().any(char::is_control) {
                return Err("invalid initial terminal directory".to_string());
            }
            format!(" --cwd {}", posix_single_quote(dir))
        }
        _ => String::new(),
    };
    let server_dir = crate::path_utils::remote_server_directory_name();
    Ok(format!(
        "SS_HELPER=''; \
         for p in \"$HOME/{server_dir}/helper\"/*/shellspan-helper; do \
           if [ -x \"$p\" ]; then SS_HELPER=\"$p\"; fi; \
         done; \
         if [ -z \"$SS_HELPER\" ] && [ -n \"${{XDG_RUNTIME_DIR:-}}\" ] && [ \"${{XDG_RUNTIME_DIR#/tmp}}\" = \"$XDG_RUNTIME_DIR\" ]; then \
           for p in \"$XDG_RUNTIME_DIR/{server_dir}/helper\"/*/shellspan-helper; do \
             if [ -x \"$p\" ]; then SS_HELPER=\"$p\"; fi; \
           done; \
         fi; \
         if [ -n \"$SS_HELPER\" ]; then \
           exec \"$SS_HELPER\" pty-attach --name {quoted_name}{cwd_flag}; \
         fi; \
         {tmux_fallback}"
    ))
}

pub(crate) fn build_persistent_tmux_command(
    session_name: &str,
    initial_directory: Option<&str>,
) -> Result<String, String> {
    let validated_name = validate_persistent_session_name(session_name)?;
    let quoted_name = posix_single_quote(validated_name);

    let (tmux_dir_arg, fallback_cd) = match initial_directory {
        Some(dir) if !dir.is_empty() => {
            if dir.chars().any(char::is_control) {
                return Err("invalid initial terminal directory".to_string());
            }
            let quoted_dir = posix_single_quote(dir);
            (format!(" -c {quoted_dir}"), format!("cd -- {quoted_dir}; "))
        }
        _ => (String::new(), String::new()),
    };

    Ok(format!(
        "if command -v tmux >/dev/null 2>&1; then \
           if tmux has-session -t {quoted_name} 2>/dev/null; then \
             exec tmux attach-session -t {quoted_name}; \
           else \
             exec tmux new-session -s {quoted_name}{tmux_dir_arg}; \
           fi; \
         else \
           printf '\\033[33m[ShellSpan]\\033[0m tmux not found on remote host; starting standard shell.\\r\\n' >&2; \
           {fallback_cd}exec \"${{SHELL:-/bin/sh}}\" -l; \
         fi"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_managed_tmux_session_names_strictly() {
        assert_eq!(
            validate_persistent_session_name("ss-0123456789abcdef").unwrap(),
            "ss-0123456789abcdef"
        );
        assert!(validate_persistent_session_name("ss-short").is_err());
        assert!(validate_persistent_session_name("other-0123456789").is_err());
        assert!(validate_persistent_session_name("ss-01234567;id").is_err());
        assert!(validate_persistent_session_name("ss-01234567ABCDEF").is_err());
        assert!(validate_persistent_session_name("-oProxyCommand=evil").is_err());
    }

    #[test]
    fn builds_safe_tmux_bootstrap_with_fallback_and_quoted_directory() {
        let cmd = build_persistent_tmux_command("ss-a1b2c3d4e5f6", Some("/srv/app's dir")).unwrap();
        assert!(cmd.contains("command -v tmux"));
        assert!(cmd.contains("tmux has-session -t 'ss-a1b2c3d4e5f6'"));
        assert!(cmd.contains("exec tmux attach-session -t 'ss-a1b2c3d4e5f6'"));
        assert!(
            cmd.contains("exec tmux new-session -s 'ss-a1b2c3d4e5f6' -c '/srv/app'\"'\"'s dir'")
        );
        assert!(cmd.contains("cd -- '/srv/app'\"'\"'s dir'; exec \"${SHELL:-/bin/sh}\" -l"));
    }

    #[test]
    fn rejects_control_characters_in_initial_directory() {
        assert!(build_persistent_tmux_command("ss-a1b2c3d4", Some("/tmp/bad\nid")).is_err());
    }

    #[test]
    fn generates_valid_fallback_names_even_for_short_non_hex_seeds() {
        let from_uuid = fallback_persistent_session_name("550e8400-e29b-41d4-a716-446655440000");
        assert_eq!(from_uuid, "ss-550e8400e29b41d4");
        assert!(validate_persistent_session_name(&from_uuid).is_ok());

        let from_short = fallback_persistent_session_name("local-1");
        assert!(validate_persistent_session_name(&from_short).is_ok());
    }

    #[test]
    fn builds_three_tier_helper_then_tmux_then_shell_bootstrap() {
        let cmd = build_persistent_session_command("ss-a1b2c3d4e5f6", Some("/srv/work dir"), true)
            .unwrap();
        assert!(cmd.contains("shellspan-helper"));
        assert!(cmd.contains("pty-attach --name 'ss-a1b2c3d4e5f6' --cwd '/srv/work dir'"));
        assert!(cmd.contains("command -v tmux"));
        assert!(cmd.contains("exec \"${SHELL:-/bin/sh}\" -l"));

        let tmux_only = build_persistent_session_command("ss-a1b2c3d4e5f6", None, false).unwrap();
        assert!(!tmux_only.contains("pty-attach"));
        assert!(tmux_only.contains("command -v tmux"));
    }
}
