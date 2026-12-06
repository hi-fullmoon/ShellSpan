//! Deterministic read-only diagnostic command validator for remote SSH hosts.
//!
//! Used by `ClientReadOnly` and `GuardedOps` modes to allow zero-prompt,
//! zero-server-setup troubleshooting (logs, services, sockets, processes)
//! without permitting arbitrary shell execution, redirection, command
//! substitution, or sensitive credential reads.

use super::path_is_sensitive_native;

const MAX_COMMAND_BYTES: usize = 2048;
const MAX_PIPELINE_STAGES: usize = 6;

const SENSITIVE_PATH_FRAGMENTS: &[&str] = &[
    "/etc/shadow",
    "/etc/gshadow",
    "/etc/sudoers",
    "/.ssh/id_",
    "/.ssh/authorized_keys",
    "/.aws/credentials",
    "/.gnupg/",
    "/.netrc",
    "/.docker/config.json",
    "/.kube/config",
    ".pem",
    ".key",
    ".p12",
    ".pfx",
];

/// Returns `true` only when `command` is a provably read-only diagnostic
/// command or pipeline with no shell metacharacter injection, no redirection,
/// no variable/command substitution, and no access to sensitive paths.
#[cfg(test)]
pub(crate) fn is_safe_remote_readonly_command(command: &str) -> bool {
    is_safe_remote_readonly_command_in_scope(command, "/")
}

/// Like [`is_safe_remote_readonly_command`], additionally enforcing that any
/// explicit absolute path passed to file-inspection commands stays within
/// `workspace` when `workspace` is narrowed (not `""` or `"/"`).
pub(crate) fn is_safe_remote_readonly_command_in_scope(command: &str, workspace: &str) -> bool {
    let trimmed = command.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_COMMAND_BYTES {
        return false;
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    let Some(stages) = parse_readonly_pipeline(trimmed) else {
        return false;
    };
    if stages.is_empty() || stages.len() > MAX_PIPELINE_STAGES {
        return false;
    }
    let scope = workspace.trim().trim_end_matches('/');
    let narrowed_scope = if scope.is_empty() { None } else { Some(scope) };
    stages
        .iter()
        .all(|tokens| validate_stage(tokens, narrowed_scope))
}

fn parse_readonly_pipeline(input: &str) -> Option<Vec<Vec<String>>> {
    let mut stages: Vec<Vec<String>> = Vec::new();
    let mut current_stage: Vec<String> = Vec::new();
    let mut current_token = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        match quote {
            Some('\'') => {
                if ch == '\'' {
                    quote = None;
                } else {
                    current_token.push(ch);
                }
            }
            Some('"') => match ch {
                '"' => quote = None,
                '\\' => {
                    let next = chars.next()?;
                    if matches!(next, '$' | '`' | '\n' | '\r') {
                        return None;
                    }
                    current_token.push(next);
                }
                '$' | '`' => return None,
                _ => current_token.push(ch),
            },
            None => match ch {
                '\'' | '"' => {
                    quote = Some(ch);
                    in_token = true;
                }
                '\\' => {
                    let next = chars.next()?;
                    if next.is_control() {
                        return None;
                    }
                    current_token.push(next);
                    in_token = true;
                }
                // Reject all shell expansion, redirection, subshells, and command chaining.
                ';' | '&' | '>' | '<' | '`' | '$' | '(' | ')' | '{' | '}' | '#' | '~' => {
                    return None;
                }
                '|' => {
                    // Reject logical OR (`||`) or `|&`.
                    if matches!(chars.peek(), Some('|' | '&')) {
                        return None;
                    }
                    if in_token {
                        current_stage.push(std::mem::take(&mut current_token));
                        in_token = false;
                    }
                    if current_stage.is_empty() {
                        return None;
                    }
                    stages.push(std::mem::take(&mut current_stage));
                }
                c if c.is_ascii_whitespace() => {
                    if in_token {
                        current_stage.push(std::mem::take(&mut current_token));
                        in_token = false;
                    }
                }
                _ => {
                    current_token.push(ch);
                    in_token = true;
                }
            },
            Some(_) => return None,
        }
    }

    if quote.is_some() {
        return None;
    }
    if in_token {
        current_stage.push(current_token);
    }
    if current_stage.is_empty() {
        return None;
    }
    stages.push(current_stage);
    Some(stages)
}

fn executable_basename(program: &str) -> Option<&str> {
    if program.is_empty() || program.contains("..") {
        return None;
    }
    if !program.contains('/') {
        return Some(program);
    }
    for prefix in ["/usr/bin/", "/bin/", "/usr/sbin/", "/sbin/"] {
        if let Some(name) = program.strip_prefix(prefix) {
            if !name.is_empty() && !name.contains('/') {
                return Some(name);
            }
        }
    }
    None
}

fn argument_targets_sensitive_path(arg: &str) -> bool {
    let lower = arg.to_ascii_lowercase();
    if path_is_sensitive_native(arg) {
        return true;
    }
    if SENSITIVE_PATH_FRAGMENTS
        .iter()
        .any(|frag| lower.contains(frag))
    {
        return true;
    }
    let basename = lower.rsplit('/').next().unwrap_or(&lower);
    basename == ".env"
        || basename.starts_with(".env.")
        || basename == "id_rsa"
        || basename == "id_ed25519"
        || basename == "id_ecdsa"
        || basename == "shadow"
        || basename == "gshadow"
        || basename == "sudoers"
}

fn path_within_scope(arg: &str, scope: &str) -> bool {
    if arg.split('/').any(|part| part == "..") {
        return false;
    }
    let normalized = arg.trim_end_matches('/');
    normalized == scope
        || normalized
            .strip_prefix(scope)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn validate_stage(tokens: &[String], narrowed_scope: Option<&str>) -> bool {
    let Some(program) = tokens.first() else {
        return false;
    };
    let Some(cmd) = executable_basename(program) else {
        return false;
    };
    let args = &tokens[1..];

    if args.iter().any(|arg| argument_targets_sensitive_path(arg)) {
        return false;
    }

    if let Some(scope) = narrowed_scope {
        let is_file_inspection_cmd = matches!(
            cmd,
            "ls" | "stat"
                | "file"
                | "cat"
                | "head"
                | "tail"
                | "wc"
                | "grep"
                | "egrep"
                | "fgrep"
                | "rg"
                | "find"
                | "du"
                | "sort"
                | "uniq"
                | "cut"
        );
        if is_file_inspection_cmd {
            for arg in args {
                if arg.split('/').any(|part| part == "..") {
                    return false;
                }
                if arg.starts_with('/') && !path_within_scope(arg, scope) {
                    return false;
                }
            }
        }
    }

    match cmd {
        // Pure read-only text/file/system inspection tools
        "ls" | "stat" | "file" | "cat" | "head" | "tail" | "wc" | "grep" | "egrep" | "fgrep"
        | "rg" | "sort" | "uniq" | "cut" | "tr" | "ps" | "pgrep" | "ss" | "netstat" | "df"
        | "du" | "free" | "uptime" | "uname" | "hostname" | "whoami" | "id" | "date" | "lsof"
        | "vmstat" | "iostat" | "mpstat" => {
            // Prevent in-place or output-file flags where supported (e.g., sort -o).
            if cmd == "sort"
                && args
                    .iter()
                    .any(|a| a == "-o" || a.starts_with("-o") || a.starts_with("--output"))
            {
                return false;
            }
            if cmd == "tail"
                && args
                    .iter()
                    .any(|a| a == "-f" || a == "-F" || a == "--follow")
            {
                return false;
            }
            true
        }
        "top" => {
            // Only allow non-interactive bounded batch snapshot (`top -b -n 1`).
            let has_batch = args.iter().any(|a| a == "-b" || a.starts_with("-b"));
            let has_iterations = args.iter().any(|a| a == "-n" || a.starts_with("-n"));
            has_batch && has_iterations
        }
        "find" => !args.iter().any(|a| {
            matches!(
                a.as_str(),
                "-exec"
                    | "-execdir"
                    | "-ok"
                    | "-okdir"
                    | "-delete"
                    | "-fprint"
                    | "-fprint0"
                    | "-fprintf"
                    | "-fls"
            )
        }),
        "systemctl" => validate_systemctl(args),
        "journalctl" => !args.iter().any(|a| {
            a == "-f"
                || a == "--follow"
                || a.starts_with("--vacuum")
                || a == "--rotate"
                || a == "--flush"
                || a == "--relinquish-var"
                || a == "--update-catalog"
                || a == "--sync"
        }),
        "docker" => validate_docker(args),
        "nginx" => validate_nginx(args),
        "ip" => validate_ip(args),
        "git" => validate_git(args),
        _ => false,
    }
}

fn first_non_flag(args: &[String]) -> Option<&str> {
    args.iter()
        .find(|arg| !arg.starts_with('-'))
        .map(String::as_str)
}

fn validate_systemctl(args: &[String]) -> bool {
    matches!(
        first_non_flag(args),
        Some(
            "status"
                | "is-active"
                | "is-enabled"
                | "is-failed"
                | "list-units"
                | "list-unit-files"
                | "list-timers"
                | "list-sockets"
                | "show"
                | "cat"
        )
    )
}

fn validate_docker(args: &[String]) -> bool {
    let mut positional = args
        .iter()
        .filter(|a| !a.starts_with('-'))
        .map(String::as_str);
    match positional.next() {
        Some("ps" | "inspect" | "images" | "version" | "info") => true,
        Some("logs") => !args.iter().any(|a| a == "-f" || a == "--follow"),
        Some("stats") => args.iter().any(|a| a == "--no-stream"),
        Some("network" | "volume") => matches!(positional.next(), Some("ls" | "inspect")),
        Some("compose") => match positional.next() {
            Some("ps") => true,
            Some("logs") => !args.iter().any(|a| a == "-f" || a == "--follow"),
            _ => false,
        },
        _ => false,
    }
}

fn validate_nginx(args: &[String]) -> bool {
    if args.is_empty() {
        return false;
    }
    let has_readonly_flag = args
        .iter()
        .any(|a| matches!(a.as_str(), "-t" | "-T" | "-v" | "-V"));
    let has_mutating_flag = args
        .iter()
        .any(|a| matches!(a.as_str(), "-s" | "-g" | "-e") || a.starts_with("-s"));
    has_readonly_flag && !has_mutating_flag
}

fn validate_ip(args: &[String]) -> bool {
    let mut positional = args
        .iter()
        .filter(|a| !a.starts_with('-'))
        .map(String::as_str);
    let object = positional.next();
    let action = positional.next();
    matches!(
        object,
        Some("addr" | "address" | "a" | "route" | "r" | "link" | "l" | "neigh" | "n")
    ) && matches!(action, None | Some("show" | "list" | "ls" | "get"))
}

fn validate_git(args: &[String]) -> bool {
    // Allow optional `-C <path>` prefix before the subcommand.
    let mut idx = 0;
    while idx < args.len() {
        if args[idx] == "-C" {
            idx += 2;
        } else if args[idx].starts_with('-') {
            return false;
        } else {
            break;
        }
    }
    let Some(subcommand) = args.get(idx).map(String::as_str) else {
        return false;
    };
    let rest = &args[idx + 1..];
    match subcommand {
        "status" | "log" | "diff" | "show" | "rev-parse" | "describe" => true,
        "branch" => !rest.iter().any(|a| {
            matches!(
                a.as_str(),
                "-d" | "-D" | "-m" | "-M" | "-c" | "-C" | "--delete" | "--move" | "--copy"
            )
        }),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_common_readonly_diagnostics_and_pipelines() {
        for cmd in [
            "systemctl status nginx --no-pager",
            "journalctl -u nginx -n 80 --no-pager",
            "tail -n 60 /var/log/nginx/error.log | grep 'timed out'",
            "ss -tulpn | grep 8080",
            "ps aux | grep java | head -n 10",
            "df -h",
            "free -m",
            "nginx -T",
            "docker ps",
            "docker logs --tail 50 api-server",
            "docker stats --no-stream",
            "ip addr show",
            "git -C /opt/apps/order-api status",
            "find /var/log/nginx -maxdepth 2 -name '*.log'",
        ] {
            assert!(
                is_safe_remote_readonly_command(cmd),
                "expected read-only diagnostic to be allowed: {cmd}"
            );
        }
    }

    #[test]
    fn blocks_writes_redirection_chaining_sensitive_paths_and_interactive_follow() {
        for cmd in [
            "",
            "rm -rf /tmp/foo",
            "systemctl restart nginx",
            "nginx -s reload",
            "tail -n 10 /var/log/nginx/error.log > /tmp/out",
            "cat /etc/nginx/nginx.conf && rm -rf /tmp/x",
            "cat /etc/nginx/nginx.conf; id",
            "echo $(whoami)",
            "cat `which ls`",
            "cat /etc/shadow",
            "cat /home/ops/.ssh/id_ed25519",
            "grep DB_PASS /opt/app/.env",
            "tail -f /var/log/nginx/access.log",
            "journalctl -f -u nginx",
            "docker logs -f api",
            "find /tmp -delete",
            "find /tmp -exec rm {} +",
            "sort -o /etc/passwd /etc/passwd",
            "ip addr add 10.0.0.1/24 dev eth0",
            "git -C /opt/app branch -D main",
            "sudo systemctl status nginx",
            "cat $SECRET_FILE",
        ] {
            assert!(
                !is_safe_remote_readonly_command(cmd),
                "expected command to be rejected: {cmd}"
            );
        }
    }

    #[test]
    fn enforces_narrowed_workspace_scope_on_file_commands_while_allowing_system_diagnostics() {
        assert!(is_safe_remote_readonly_command_in_scope(
            "tail -n 50 /var/log/nginx/error.log | grep timeout",
            "/var/log/nginx"
        ));
        assert!(is_safe_remote_readonly_command_in_scope(
            "systemctl status nginx --no-pager",
            "/var/log/nginx"
        ));
        assert!(!is_safe_remote_readonly_command_in_scope(
            "cat /etc/passwd",
            "/var/log/nginx"
        ));
        assert!(!is_safe_remote_readonly_command_in_scope(
            "cat ../other.log",
            "/var/log/nginx"
        ));
        assert!(!is_safe_remote_readonly_command_in_scope(
            "cat /var/log/nginx-other/access.log",
            "/var/log/nginx"
        ));
    }
}
