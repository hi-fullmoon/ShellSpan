use std::ffi::OsString;
use std::path::Path;

use crate::models::{JumpHostConfig, RemoteConnectionRequest, SessionCreateRequest};

const MAX_IDENTIFIER_LEN: usize = 255;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SystemSshTarget {
    Alias(String),
    Direct {
        host: String,
        port: u16,
        username: String,
        identity_files: Vec<String>,
        jump_host: Option<DirectJumpHost>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DirectJumpHost {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SystemSshCommandKind {
    InteractiveTerminal,
    PreflightBatchProbe,
    ConfigDump,
    SftpSubsystem,
    NonInteractiveExec,
}

impl SystemSshTarget {
    pub(crate) fn from_session_request(request: &SessionCreateRequest) -> Result<Self, String> {
        Self::from_fields(
            request.openssh_alias.as_deref(),
            &request.host,
            request.port,
            &request.username,
            request.identity_files.as_deref(),
            request.jump_host.as_ref(),
        )
    }

    pub(crate) fn from_remote_request(request: &RemoteConnectionRequest) -> Result<Self, String> {
        Self::from_fields(
            request.openssh_alias.as_deref(),
            &request.host,
            request.port,
            &request.username,
            request.identity_files.as_deref(),
            request.jump_host.as_ref(),
        )
    }

    pub(crate) fn from_fields(
        openssh_alias: Option<&str>,
        host: &str,
        port: u16,
        username: &str,
        identity_files: Option<&[String]>,
        jump_host: Option<&JumpHostConfig>,
    ) -> Result<Self, String> {
        if let Some(raw_alias) = openssh_alias {
            let trimmed = raw_alias.trim();
            if !trimmed.is_empty() {
                let alias = validate_openssh_alias(trimmed)?;
                return Ok(Self::Alias(alias.to_string()));
            }
        }

        let clean_host = validate_ssh_host(host)?;
        let clean_username = validate_ssh_username(username)?;
        if port == 0 {
            return Err("SSH port must be between 1 and 65535".to_string());
        }

        let mut clean_identities = Vec::new();
        if let Some(files) = identity_files {
            for item in files {
                let trimmed = item.trim();
                if trimmed.is_empty() {
                    continue;
                }
                clean_identities.push(validate_identity_file(trimmed)?.to_string());
            }
        }

        let clean_jump = match jump_host {
            Some(jump) => {
                if jump.port == 0 {
                    return Err("Jump host port must be between 1 and 65535".to_string());
                }
                Some(DirectJumpHost {
                    host: validate_ssh_host(&jump.host)?.to_string(),
                    port: jump.port,
                    username: validate_ssh_username(&jump.username)?.to_string(),
                })
            }
            None => None,
        };

        Ok(Self::Direct {
            host: clean_host.to_string(),
            port,
            username: clean_username.to_string(),
            identity_files: clean_identities,
            jump_host: clean_jump,
        })
    }

    pub(crate) fn destination_arg(&self) -> String {
        match self {
            Self::Alias(alias) => alias.clone(),
            Self::Direct { host, .. } => host.clone(),
        }
    }

    pub(crate) fn control_key(&self) -> String {
        match self {
            Self::Alias(alias) => format!("alias:{alias}"),
            Self::Direct {
                host,
                port,
                username,
                jump_host,
                ..
            } => {
                let jump_part = match jump_host {
                    Some(jump) => format!("|jump:{}@{}:{}", jump.username, jump.host, jump.port),
                    None => String::new(),
                };
                format!("direct:{username}@{host}:{port}{jump_part}")
            }
        }
    }
}

pub(crate) fn validate_openssh_alias(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_IDENTIFIER_LEN {
        return Err("OpenSSH host alias must be between 1 and 255 characters".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("OpenSSH host alias cannot start with '-'".to_string());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '*' | '?' | '!'))
    {
        return Err(
            "OpenSSH host alias cannot contain whitespace, control characters, or wildcards"
                .to_string(),
        );
    }
    Ok(trimmed)
}

pub(crate) fn validate_ssh_host(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_IDENTIFIER_LEN {
        return Err("SSH host must be between 1 and 255 characters".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("SSH host cannot start with '-'".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("SSH host cannot contain whitespace or control characters".to_string());
    }
    Ok(trimmed)
}

pub(crate) fn validate_ssh_username(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_IDENTIFIER_LEN {
        return Err("SSH username must be between 1 and 255 characters".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("SSH username cannot start with '-'".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("SSH username cannot contain whitespace or control characters".to_string());
    }
    Ok(trimmed)
}

pub(crate) fn validate_identity_file(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return Err("SSH identity file path is invalid".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("SSH identity file path cannot start with '-'".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("SSH identity file path cannot contain control characters".to_string());
    }
    Ok(trimmed)
}

fn format_jump_spec(jump: &DirectJumpHost) -> String {
    let host = if jump.host.contains(':') && !jump.host.starts_with('[') {
        format!("[{}]", jump.host)
    } else {
        jump.host.clone()
    };
    if jump.port == 22 {
        format!("{}@{host}", jump.username)
    } else {
        format!("{}@{host}:{}", jump.username, jump.port)
    }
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

pub(crate) fn initial_directory_remote_command(initial_directory: &str) -> Result<String, String> {
    if initial_directory.is_empty() || initial_directory.chars().any(char::is_control) {
        return Err("invalid initial terminal directory".to_string());
    }
    let quoted = posix_single_quote(initial_directory);
    Ok(format!("cd -- {quoted}; exec \"${{SHELL:-/bin/sh}}\" -l"))
}

pub(crate) fn build_ssh_args(
    target: &SystemSshTarget,
    kind: SystemSshCommandKind,
    control_path: Option<&Path>,
    initial_directory: Option<&str>,
) -> Result<Vec<OsString>, String> {
    let mut args: Vec<OsString> = Vec::new();

    match kind {
        SystemSshCommandKind::ConfigDump => {
            args.push(OsString::from("-G"));
            push_direct_target_options(&mut args, target);
            args.push(OsString::from("--"));
            args.push(OsString::from(target.destination_arg()));
            return Ok(args);
        }
        SystemSshCommandKind::InteractiveTerminal => {
            args.push(OsString::from("-tt"));
        }
        SystemSshCommandKind::PreflightBatchProbe
        | SystemSshCommandKind::SftpSubsystem
        | SystemSshCommandKind::NonInteractiveExec => {
            args.push(OsString::from("-T"));
            args.push(OsString::from("-o"));
            args.push(OsString::from("BatchMode=yes"));
        }
    }

    args.push(OsString::from("-o"));
    args.push(OsString::from("ServerAliveInterval=20"));
    args.push(OsString::from("-o"));
    args.push(OsString::from("ServerAliveCountMax=3"));
    args.push(OsString::from("-o"));
    args.push(OsString::from("ConnectTimeout=15"));

    if let Some(socket_path) = control_path {
        let socket_str = socket_path.to_string_lossy();
        if socket_str.chars().any(char::is_control) {
            return Err("invalid ControlPath socket path".to_string());
        }
        args.push(OsString::from("-o"));
        args.push(OsString::from("ControlMaster=auto"));
        args.push(OsString::from("-o"));
        let mut opt = OsString::from("ControlPath=");
        opt.push(socket_path.as_os_str());
        args.push(opt);
        args.push(OsString::from("-o"));
        args.push(OsString::from("ControlPersist=10m"));
    }

    push_direct_target_options(&mut args, target);

    args.push(OsString::from("--"));
    args.push(OsString::from(target.destination_arg()));

    match kind {
        SystemSshCommandKind::InteractiveTerminal => {
            if let Some(dir) = initial_directory {
                args.push(OsString::from(initial_directory_remote_command(dir)?));
            }
        }
        SystemSshCommandKind::PreflightBatchProbe => {
            args.push(OsString::from("exit 0"));
        }
        SystemSshCommandKind::SftpSubsystem => {
            // Insert `-s` before `--` is preferred by OpenSSH; handled below.
        }
        SystemSshCommandKind::NonInteractiveExec | SystemSshCommandKind::ConfigDump => {}
    }

    if kind == SystemSshCommandKind::SftpSubsystem {
        if let Some(sep) = args.iter().position(|arg| arg == "--") {
            args.insert(sep, OsString::from("-s"));
        } else {
            args.push(OsString::from("-s"));
        }
        args.push(OsString::from("sftp"));
    }

    Ok(args)
}

fn push_direct_target_options(args: &mut Vec<OsString>, target: &SystemSshTarget) {
    if let SystemSshTarget::Direct {
        port,
        username,
        identity_files,
        jump_host,
        ..
    } = target
    {
        args.push(OsString::from("-p"));
        args.push(OsString::from(port.to_string()));
        args.push(OsString::from("-l"));
        args.push(OsString::from(username));
        for identity in identity_files {
            args.push(OsString::from("-i"));
            args.push(OsString::from(identity));
        }
        if let Some(jump) = jump_host {
            args.push(OsString::from("-J"));
            args.push(OsString::from(format_jump_spec(jump)));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn rejects_flag_injection_in_alias_host_and_username() {
        assert!(validate_openssh_alias("-oProxyCommand=evil").is_err());
        assert!(validate_openssh_alias("prod box").is_err());
        assert!(validate_openssh_alias("prod*").is_err());
        assert!(validate_ssh_host("-oStrictHostKeyChecking=no").is_err());
        assert!(validate_ssh_host("example.com\nProxyCommand").is_err());
        assert!(validate_ssh_username("-lroot").is_err());
        assert!(validate_identity_file("-oProxyCommand=id").is_err());
    }

    #[test]
    fn builds_alias_interactive_args_with_separator_and_never_disables_host_key_checking() {
        let target = SystemSshTarget::Alias("corp-prod".to_string());
        let socket = PathBuf::from("/tmp/ss-cm-1000/abcd1234.sock");
        let args = build_ssh_args(
            &target,
            SystemSshCommandKind::InteractiveTerminal,
            Some(&socket),
            Some("/srv/app's dir"),
        )
        .unwrap();
        let strings: Vec<String> = args
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(strings[0], "-tt");
        assert!(strings.iter().any(|s| s == "ControlMaster=auto"));
        assert!(strings
            .iter()
            .any(|s| s == "ControlPath=/tmp/ss-cm-1000/abcd1234.sock"));
        assert!(!strings
            .iter()
            .any(|s| s.contains("StrictHostKeyChecking=no")));
        let sep_idx = strings.iter().position(|s| s == "--").unwrap();
        assert_eq!(strings[sep_idx + 1], "corp-prod");
        assert!(strings[sep_idx + 2].contains("cd -- '/srv/app'\"'\"'s dir'"));
    }

    #[test]
    fn builds_direct_target_args_with_jump_and_identities() {
        let target = SystemSshTarget::Direct {
            host: "10.0.0.10".to_string(),
            port: 2222,
            username: "deploy".to_string(),
            identity_files: vec!["~/.ssh/id_ed25519_sk".to_string()],
            jump_host: Some(DirectJumpHost {
                host: "bastion.example.com".to_string(),
                port: 2200,
                username: "jump".to_string(),
            }),
        };
        let args = build_ssh_args(
            &target,
            SystemSshCommandKind::PreflightBatchProbe,
            None,
            None,
        )
        .unwrap();
        let strings: Vec<String> = args
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(strings.contains(&"BatchMode=yes".to_string()));
        assert!(strings.contains(&"2222".to_string()));
        assert!(strings.contains(&"deploy".to_string()));
        assert!(strings.contains(&"~/.ssh/id_ed25519_sk".to_string()));
        assert!(strings.contains(&"jump@bastion.example.com:2200".to_string()));
        let sep_idx = strings.iter().position(|s| s == "--").unwrap();
        assert_eq!(strings[sep_idx + 1], "10.0.0.10");
        assert_eq!(strings[sep_idx + 2], "exit 0");
    }

    #[test]
    fn builds_sftp_subsystem_args_with_flag_before_separator() {
        let target = SystemSshTarget::Alias("corp-sftp".to_string());
        let args =
            build_ssh_args(&target, SystemSshCommandKind::SftpSubsystem, None, None).unwrap();
        let strings: Vec<String> = args
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        let s_idx = strings.iter().position(|s| s == "-s").unwrap();
        let sep_idx = strings.iter().position(|s| s == "--").unwrap();
        assert!(s_idx < sep_idx);
        assert!(strings.contains(&"BatchMode=yes".to_string()));
        assert_eq!(strings[sep_idx + 1], "corp-sftp");
        assert_eq!(strings[sep_idx + 2], "sftp");
    }
}
