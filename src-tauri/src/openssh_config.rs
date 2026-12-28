use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use crate::models::{
    AuthMethod, OpenSshConfigHost, OpenSshConfigJumpHost, OpenSshConfigSnapshot, SshTransportMode,
};

const MAX_INCLUDE_DEPTH: usize = 8;
const MAX_CONFIG_FILE_BYTES: u64 = 1_048_576;
const MAX_INCLUDED_FILES: usize = 64;

fn read_bounded_config_file(path: &Path) -> std::io::Result<String> {
    let metadata = fs::metadata(path)?;
    if !metadata.is_file() || metadata.len() > MAX_CONFIG_FILE_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "OpenSSH config file exceeds maximum supported size",
        ));
    }
    fs::read_to_string(path)
}

pub(crate) fn current_os_username() -> Option<String> {
    #[cfg(windows)]
    let candidates = ["USERNAME", "USER"];
    #[cfg(not(windows))]
    let candidates = ["USER", "LOGNAME"];

    for key in candidates {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

pub(crate) fn expand_tilde_path(raw: &str, home_dir: &Path) -> PathBuf {
    if raw == "~" {
        return home_dir.to_path_buf();
    }
    if let Some(suffix) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        return home_dir.join(suffix);
    }
    PathBuf::from(raw)
}

pub(crate) fn resolve_identity_file_path(raw: &str, home_dir: &Path) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        return expand_tilde_path(trimmed, home_dir);
    }
    let path = PathBuf::from(trimmed);
    if path.is_absolute() {
        path
    } else {
        home_dir.join(".ssh").join(path)
    }
}

pub(crate) fn read_openssh_config_snapshot(
    home_dir: &Path,
) -> Result<OpenSshConfigSnapshot, String> {
    read_openssh_config_snapshot_with_default_user(home_dir, current_os_username())
}

pub(crate) fn read_openssh_config_snapshot_with_default_user(
    home_dir: &Path,
    default_username: Option<String>,
) -> Result<OpenSshConfigSnapshot, String> {
    let config_path = home_dir.join(".ssh").join("config");
    let content = match read_bounded_config_file(&config_path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(OpenSshConfigSnapshot {
                found: false,
                default_username,
                hosts: Vec::new(),
            });
        }
        Err(error) => {
            return Err(format!(
                "failed to read OpenSSH config {}: {error}",
                config_path.display()
            ));
        }
    };

    let mut visited = HashSet::new();
    if let Ok(canonical) = fs::canonicalize(&config_path) {
        visited.insert(canonical);
    } else {
        visited.insert(config_path.clone());
    }

    let ssh_dir = home_dir.join(".ssh");
    let mut state = ParserState::default();
    let mut included_count = 0usize;
    parse_config_lines(
        &content,
        home_dir,
        &ssh_dir,
        0,
        &mut visited,
        &mut included_count,
        &mut state,
    );

    let hosts = materialize_hosts(&state, default_username.as_deref());
    Ok(OpenSshConfigSnapshot {
        found: true,
        default_username,
        hosts,
    })
}

#[derive(Default)]
struct OptionBag {
    scalars: HashMap<String, String>,
    identity_files: Vec<String>,
    identity_files_disabled: bool,
}

impl OptionBag {
    fn set(&mut self, key: &str, value: String) {
        if key == "identityfile" {
            if value.eq_ignore_ascii_case("none") {
                if self.identity_files.is_empty() {
                    self.identity_files_disabled = true;
                }
            } else if !self.identity_files_disabled && !self.identity_files.contains(&value) {
                self.identity_files.push(value);
            }
            return;
        }
        if !self.scalars.contains_key(key) {
            self.scalars.insert(key.to_string(), value);
        }
    }

    fn merge_from(&mut self, other: &OptionBag) {
        for (key, value) in &other.scalars {
            if !self.scalars.contains_key(key) {
                self.scalars.insert(key.clone(), value.clone());
            }
        }
        if !self.identity_files_disabled {
            if self.identity_files.is_empty() && other.identity_files_disabled {
                self.identity_files_disabled = true;
            } else {
                for identity in &other.identity_files {
                    if !self.identity_files.contains(identity) {
                        self.identity_files.push(identity.clone());
                    }
                }
            }
        }
    }
}

struct SshBlock {
    aliases: Vec<String>,
    options: OptionBag,
}

#[derive(Default)]
struct ParserState {
    globals: OptionBag,
    blocks: Vec<SshBlock>,
    active_block_index: Option<usize>,
    in_unsupported_match: bool,
    saw_match_block: bool,
}

fn tokenize(line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;

    for ch in line.chars() {
        if let Some(active_quote) = quote {
            if ch == active_quote {
                quote = None;
            } else {
                current.push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            quote = Some(ch);
        } else if ch.is_whitespace()
            || (ch == '='
                && ((tokens.is_empty() && !current.is_empty())
                    || (tokens.len() == 1 && current.is_empty())))
        {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
        } else if ch == '#' {
            break;
        } else {
            current.push(ch);
        }
    }

    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn split_logical_lines(content: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut buffer = String::new();
    for raw_line in content.lines() {
        let trimmed_end = raw_line.trim_end_matches('\r');
        if let Some(continued) = trimmed_end.strip_suffix('\\') {
            buffer.push_str(continued);
            buffer.push(' ');
        } else {
            buffer.push_str(trimmed_end);
            lines.push(std::mem::take(&mut buffer));
        }
    }
    if !buffer.is_empty() {
        lines.push(buffer);
    }
    lines
}

fn parse_config_lines(
    content: &str,
    home_dir: &Path,
    ssh_dir: &Path,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    included_count: &mut usize,
    state: &mut ParserState,
) {
    for line in split_logical_lines(content) {
        let tokens = tokenize(line.trim());
        if tokens.len() < 2 {
            continue;
        }
        let key = tokens[0].to_ascii_lowercase();
        if key == "include" {
            if depth >= MAX_INCLUDE_DEPTH || state.in_unsupported_match {
                continue;
            }
            for pattern in &tokens[1..] {
                for included_path in resolve_include_paths(pattern, home_dir, ssh_dir) {
                    if *included_count >= MAX_INCLUDED_FILES {
                        break;
                    }
                    let dedup_key =
                        fs::canonicalize(&included_path).unwrap_or_else(|_| included_path.clone());
                    if !visited.insert(dedup_key.clone()) {
                        continue;
                    }
                    *included_count += 1;
                    if let Ok(included_content) = read_bounded_config_file(&included_path) {
                        parse_config_lines(
                            &included_content,
                            home_dir,
                            ssh_dir,
                            depth + 1,
                            visited,
                            included_count,
                            state,
                        );
                    }
                    visited.remove(&dedup_key);
                }
            }
            continue;
        }
        if key == "host" {
            state.in_unsupported_match = false;
            state.blocks.push(SshBlock {
                aliases: tokens[1..].to_vec(),
                options: OptionBag::default(),
            });
            state.active_block_index = Some(state.blocks.len() - 1);
            continue;
        }
        if key == "match" {
            state.in_unsupported_match = true;
            state.saw_match_block = true;
            state.active_block_index = None;
            continue;
        }
        if state.in_unsupported_match {
            continue;
        }
        let value = tokens[1..].join(" ");
        if let Some(index) = state.active_block_index {
            state.blocks[index].options.set(&key, value);
        } else {
            state.globals.set(&key, value);
        }
    }
}

fn resolve_include_paths(pattern: &str, home_dir: &Path, ssh_dir: &Path) -> Vec<PathBuf> {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let expanded = if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        expand_tilde_path(trimmed, home_dir)
    } else {
        let candidate = PathBuf::from(trimmed);
        if candidate.is_absolute() {
            candidate
        } else {
            ssh_dir.join(candidate)
        }
    };

    let raw = expanded.to_string_lossy();
    if !raw.contains('*') && !raw.contains('?') {
        return if expanded.is_file() {
            vec![expanded]
        } else {
            Vec::new()
        };
    }

    let mut current_paths: Vec<PathBuf> = Vec::new();
    let mut components = expanded.components().peekable();
    let mut prefix = PathBuf::new();

    while let Some(component) = components.peek() {
        match component {
            std::path::Component::Prefix(_) | std::path::Component::RootDir => {
                prefix.push(components.next().unwrap().as_os_str());
            }
            _ => break,
        }
    }
    current_paths.push(if prefix.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        prefix
    });

    for component in components {
        let segment = component.as_os_str().to_string_lossy();
        let has_wildcard = segment.contains('*') || segment.contains('?');
        let mut next_paths = Vec::new();
        for base in current_paths {
            if !has_wildcard {
                let candidate = base.join(component.as_os_str());
                if candidate.exists() {
                    next_paths.push(candidate);
                }
            } else if let Ok(entries) = fs::read_dir(&base) {
                let mut matched = Vec::new();
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if matches_wildcard(&name, &segment) {
                        matched.push(entry.path());
                    }
                }
                matched.sort();
                next_paths.extend(matched);
            }
        }
        current_paths = next_paths;
        if current_paths.is_empty() {
            break;
        }
    }

    current_paths.retain(|path| path.is_file());
    current_paths.sort();
    current_paths
}

fn matches_wildcard(text: &str, pattern: &str) -> bool {
    let t: Vec<char> = text.chars().collect();
    let p: Vec<char> = pattern.chars().collect();
    let (mut ti, mut pi) = (0, 0);
    let (mut star_idx, mut match_idx) = (None, 0);

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            ti += 1;
            pi += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(star) = star_idx {
            pi = star + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn block_applies_to_alias(patterns: &[String], alias: &str) -> bool {
    let mut matched_positive = false;
    for pattern in patterns {
        if let Some(negated) = pattern.strip_prefix('!') {
            if matches_wildcard(alias, negated) {
                return false;
            }
        } else if matches_wildcard(alias, pattern) {
            matched_positive = true;
        }
    }
    matched_positive
}

fn parse_port(value: Option<&str>) -> u16 {
    value
        .and_then(|raw| raw.parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(22)
}

fn parse_proxy_jump(
    value: Option<&str>,
    default_username: Option<&str>,
) -> Option<OpenSshConfigJumpHost> {
    let value = value?.trim();
    if value.is_empty() || value.eq_ignore_ascii_case("none") || value.contains(',') {
        return None;
    }
    let (username, target) = match value.rsplit_once('@') {
        Some((user, rest)) => (user.trim().to_string(), rest.trim()),
        None => (default_username.unwrap_or("").trim().to_string(), value),
    };
    if username.is_empty() || target.is_empty() {
        return None;
    }

    let (host, port) = if let Some(rest) = target.strip_prefix('[') {
        let (bracketed_host, tail) = rest.split_once(']')?;
        let port = match tail.strip_prefix(':') {
            Some(port_str) => parse_port(Some(port_str)),
            None if tail.is_empty() => 22,
            None => return None,
        };
        (bracketed_host.to_string(), port)
    } else if let Some((h, p)) = target.rsplit_once(':') {
        if !h.contains(':') {
            (h.to_string(), parse_port(Some(p)))
        } else {
            (target.to_string(), 22)
        }
    } else {
        (target.to_string(), 22)
    };

    if host.is_empty() {
        return None;
    }
    Some(OpenSshConfigJumpHost {
        host,
        port,
        username,
        auth_method: AuthMethod::Auto,
    })
}

fn materialize_hosts(
    state: &ParserState,
    default_username: Option<&str>,
) -> Vec<OpenSshConfigHost> {
    let mut concrete_aliases = Vec::new();
    let mut seen_aliases = HashSet::new();

    for block in &state.blocks {
        for alias in &block.aliases {
            if alias.starts_with('!') || alias.contains('*') || alias.contains('?') {
                continue;
            }
            if seen_aliases.insert(alias.clone()) {
                concrete_aliases.push(alias.clone());
            }
        }
    }

    let mut hosts = Vec::new();
    for alias in concrete_aliases {
        let mut options = OptionBag::default();
        options.merge_from(&state.globals);
        for block in &state.blocks {
            if block_applies_to_alias(&block.aliases, &alias) {
                options.merge_from(&block.options);
            }
        }
        let host = options
            .scalars
            .get("hostname")
            .cloned()
            .unwrap_or_else(|| alias.clone());
        let username = options
            .scalars
            .get("user")
            .cloned()
            .or_else(|| default_username.map(str::to_string))
            .unwrap_or_default();
        if host.trim().is_empty() || username.trim().is_empty() {
            continue;
        }
        let proxy_jump_raw = options.scalars.get("proxyjump").map(String::as_str);
        let jump_host = parse_proxy_jump(proxy_jump_raw, default_username);
        let mut warnings = Vec::new();
        let mut compatibility_reasons = Vec::new();
        if let Some(raw) = proxy_jump_raw {
            if jump_host.is_none() && !raw.eq_ignore_ascii_case("none") {
                warnings.push("unsupported-proxy-jump".to_string());
                compatibility_reasons.push("multi-hop-proxy-jump".to_string());
            }
        }
        if options
            .scalars
            .get("proxycommand")
            .is_some_and(|v| !v.trim().is_empty() && !v.eq_ignore_ascii_case("none"))
        {
            compatibility_reasons.push("proxy-command".to_string());
        }
        if options
            .scalars
            .get("gssapiauthentication")
            .is_some_and(|v| v.eq_ignore_ascii_case("yes"))
        {
            compatibility_reasons.push("gssapi-auth".to_string());
        }
        let has_sk_identity = options.identity_files.iter().any(|path| {
            let lower = path.to_ascii_lowercase();
            lower.contains("_sk") || lower.contains("-sk")
        });
        let has_sk_provider = options
            .scalars
            .get("securitykeyprovider")
            .is_some_and(|v| !v.trim().is_empty() && !v.eq_ignore_ascii_case("none"));
        if has_sk_identity || has_sk_provider {
            compatibility_reasons.push("hardware-security-key".to_string());
        }
        if options
            .scalars
            .get("identityagent")
            .is_some_and(|v| !v.trim().is_empty() && !v.eq_ignore_ascii_case("none"))
        {
            compatibility_reasons.push("identity-agent".to_string());
        }
        if options
            .scalars
            .get("controlmaster")
            .is_some_and(|v| !v.trim().is_empty() && !v.eq_ignore_ascii_case("no"))
        {
            compatibility_reasons.push("control-master".to_string());
        }
        if state.saw_match_block {
            compatibility_reasons.push("match-block".to_string());
        }
        let recommends_system_openssh = compatibility_reasons.iter().any(|reason| {
            matches!(
                reason.as_str(),
                "proxy-command"
                    | "multi-hop-proxy-jump"
                    | "gssapi-auth"
                    | "hardware-security-key"
                    | "identity-agent"
            )
        });
        let recommended_transport =
            recommends_system_openssh.then_some(SshTransportMode::SystemOpenSsh);
        hosts.push(OpenSshConfigHost {
            alias: alias.clone(),
            host,
            port: parse_port(options.scalars.get("port").map(String::as_str)),
            username,
            identity_files: options.identity_files,
            jump_host,
            warnings,
            recommended_transport,
            compatibility_reasons,
        });
    }
    hosts
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn parses_hosts_wildcards_multiple_identity_files_and_default_user() {
        let temp = tempdir().unwrap();
        let ssh_dir = temp.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        fs::write(
            ssh_dir.join("config"),
            r#"
Host abu-server
  HostName=47.120.76.178

Host prod
  HostName 10.0.0.10
  User deploy
  Port=2222
  IdentityFile ~/.ssh/id_ed25519
  IdentityFile "~/.ssh/deploy key"
  ProxyJump bastion@jump.example.test:2200

Match host prod
  User leaked-user

Host no-key
  HostName 10.0.0.11
  IdentityFile none

Host *
  User fallback-user
  IdentityFile ~/.ssh/id_rsa
"#,
        )
        .unwrap();

        let snapshot =
            read_openssh_config_snapshot_with_default_user(temp.path(), Some("alice".into()))
                .unwrap();

        assert!(snapshot.found);
        assert_eq!(snapshot.hosts.len(), 3);

        assert_eq!(snapshot.hosts[0].alias, "abu-server");
        assert_eq!(snapshot.hosts[0].host, "47.120.76.178");
        assert_eq!(snapshot.hosts[0].username, "fallback-user");
        assert_eq!(snapshot.hosts[0].identity_files, vec!["~/.ssh/id_rsa"]);

        assert_eq!(snapshot.hosts[1].alias, "prod");
        assert_eq!(snapshot.hosts[1].port, 2222);
        assert_eq!(snapshot.hosts[1].username, "deploy");
        assert_eq!(
            snapshot.hosts[1].identity_files,
            vec!["~/.ssh/id_ed25519", "~/.ssh/deploy key", "~/.ssh/id_rsa"]
        );
        assert_eq!(
            snapshot.hosts[1].jump_host.as_ref().map(|j| (
                &j.host,
                j.port,
                &j.username,
                j.auth_method
            )),
            Some((
                &"jump.example.test".to_string(),
                2200,
                &"bastion".to_string(),
                AuthMethod::Auto
            ))
        );

        assert_eq!(snapshot.hosts[2].alias, "no-key");
        assert!(snapshot.hosts[2].identity_files.is_empty());
    }

    #[test]
    fn falls_back_to_os_username_when_user_directive_is_absent() {
        let temp = tempdir().unwrap();
        let ssh_dir = temp.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        fs::write(ssh_dir.join("config"), "Host devbox\n  HostName 10.0.0.5\n").unwrap();

        let snapshot =
            read_openssh_config_snapshot_with_default_user(temp.path(), Some("alice".into()))
                .unwrap();

        assert_eq!(snapshot.hosts.len(), 1);
        assert_eq!(snapshot.hosts[0].alias, "devbox");
        assert_eq!(snapshot.hosts[0].username, "alice");
    }

    #[test]
    fn expands_glob_includes_in_sorted_order_and_guards_against_cycles() {
        let temp = tempdir().unwrap();
        let ssh_dir = temp.path().join(".ssh");
        let include_dir = ssh_dir.join("config.d");
        fs::create_dir_all(&include_dir).unwrap();
        fs::write(
            ssh_dir.join("config"),
            "Include config.d/*.conf\nHost main\n  HostName 10.0.0.1\n  User root\n",
        )
        .unwrap();
        fs::write(
            include_dir.join("01-alpha.conf"),
            "Include ../config\nHost alpha\n  HostName 10.0.0.2\n  User ops\n",
        )
        .unwrap();
        fs::write(
            include_dir.join("02-beta.conf"),
            "Host beta\n  HostName 10.0.0.3\n  User dev\n",
        )
        .unwrap();

        let snapshot =
            read_openssh_config_snapshot_with_default_user(temp.path(), Some("alice".into()))
                .unwrap();

        let aliases: Vec<&str> = snapshot.hosts.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(aliases, vec!["alpha", "beta", "main"]);
    }

    #[test]
    fn returns_found_false_when_config_file_does_not_exist() {
        let temp = tempdir().unwrap();
        let snapshot =
            read_openssh_config_snapshot_with_default_user(temp.path(), Some("alice".into()))
                .unwrap();
        assert!(!snapshot.found);
        assert!(snapshot.hosts.is_empty());
    }

    #[test]
    fn recommends_system_openssh_for_proxy_command_gssapi_and_fido2_keys() {
        let temp = tempdir().unwrap();
        let ssh_dir = temp.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        fs::write(
            ssh_dir.join("config"),
            r#"
Host corp-ssm
  HostName i-0123456789abcdef
  User ec2-user
  ProxyCommand aws ssm start-session --target %h
  ControlMaster auto

Host corp-fido
  HostName prod.example.com
  User deploy
  IdentityFile ~/.ssh/id_ed25519_sk
  GSSAPIAuthentication yes

Host plain-box
  HostName 10.0.0.8
  User root
"#,
        )
        .unwrap();

        let snapshot =
            read_openssh_config_snapshot_with_default_user(temp.path(), Some("alice".into()))
                .unwrap();
        assert_eq!(snapshot.hosts.len(), 3);

        let ssm = snapshot
            .hosts
            .iter()
            .find(|h| h.alias == "corp-ssm")
            .unwrap();
        assert_eq!(
            ssm.recommended_transport,
            Some(SshTransportMode::SystemOpenSsh)
        );
        assert!(ssm
            .compatibility_reasons
            .contains(&"proxy-command".to_string()));
        assert!(ssm
            .compatibility_reasons
            .contains(&"control-master".to_string()));

        let fido = snapshot
            .hosts
            .iter()
            .find(|h| h.alias == "corp-fido")
            .unwrap();
        assert_eq!(
            fido.recommended_transport,
            Some(SshTransportMode::SystemOpenSsh)
        );
        assert!(fido
            .compatibility_reasons
            .contains(&"hardware-security-key".to_string()));
        assert!(fido
            .compatibility_reasons
            .contains(&"gssapi-auth".to_string()));

        let plain = snapshot
            .hosts
            .iter()
            .find(|h| h.alias == "plain-box")
            .unwrap();
        assert_eq!(plain.recommended_transport, None);
        assert!(plain.compatibility_reasons.is_empty());
    }
}
